import * as path from 'node:path';

import type * as dsql from '@aws-cdk/aws-dsql-alpha';
import * as cdk from 'aws-cdk-lib';
import type * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';

import { Construct } from 'constructs';
import { LambdaFunction } from '../lambda-function';

interface DatabaseMigrationProps {
  /**
   * The name of the migration function
   */
  functionName: string;
  /**
   * The cluster to migrate
   */
  cluster: dsql.ICluster;
  /**
   * The iam roles of the functions which connect as the application database role. The
   * migration maps each of them to it with AWS IAM GRANT
   */
  appRoles: iam.IRole[];
  /**
   * The removal policy for the function's log group
   */
  removalPolicy: cdk.RemovalPolicy;
  /**
   * How long the migration can run for
   */
  timeout: cdk.Duration;
  /**
   * The memory size of the migration function in mb
   */
  memorySize: number;
  /**
   * Powertools and other environment variables for the function
   */
  environment: Record<string, string>;
}

/**
 * Runs the database migrations at deploy time, as `admin`.
 *
 * The function creates the application database role, applies the committed drizzle
 * migrations (one ddl statement per transaction, as aurora dsql requires, which is also how
 * the trigger function and the triggers are applied) and grants the application role the
 * least it needs on each table.
 *
 * It is also what wakes an idle cluster: CreateStream fails unless the cluster is ACTIVE,
 * so the cdc stream is ordered after this resource.
 */
export class DatabaseMigration extends Construct {
  public readonly customResource: cdk.CustomResource;
  public readonly function: LambdaFunction;

  constructor(scope: Construct, id: string, props: DatabaseMigrationProps) {
    super(scope, id);

    const {
      functionName,
      cluster,
      appRoles,
      removalPolicy,
      timeout,
      memorySize,
      environment,
    } = props;

    this.function = new LambdaFunction(this, `${id}Function`, {
      functionName,
      description: `Gilmore Bikes database migration (${functionName})`,
      entry: path.join(
        __dirname,
        '../../stateless/src/adapters/primary/migrate-database/migrate-database.adapter.ts',
      ),
      removalPolicy,
      timeout,
      memorySize,
      environment: {
        ...environment,
        CLUSTER_USER: 'admin',
      },
      // the committed migrations are read from disk at runtime, so they are copied into
      // the bundle rather than imported
      assetFolders: [
        {
          source: path.join(__dirname, '../../drizzle'),
          destination: 'drizzle',
        },
      ],
    });

    // only this function connects as admin, which is what dsql:DbConnectAdmin allows
    cluster.grantConnectAdmin(this.function.function);

    const provider = new cr.Provider(this, `${id}Provider`, {
      onEventHandler: this.function.function,
      logGroup: new logs.LogGroup(this, `${id}ProviderLogGroup`, {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy,
      }),
    });

    this.customResource = new cdk.CustomResource(this, `${id}Resource`, {
      serviceToken: provider.serviceToken,
      properties: {
        AppIamRoleArns: appRoles.map(({ roleArn }) => roleArn),
        // a new value on every deploy would re-run the migration for nothing: migrate()
        // skips statements it has already recorded, so re-running is cheap but pointless.
        // the resource re-runs when this changes (i.e. when a migration is added)
        MigrationsHash: cdk.FileSystem.fingerprint(
          path.join(__dirname, '../../drizzle'),
        ),
      },
    });

    this.customResource.node.addDependency(this.function.function);
  }
}
