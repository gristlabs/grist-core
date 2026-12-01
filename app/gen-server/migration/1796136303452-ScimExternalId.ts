import { MigrationInterface, QueryRunner, TableColumn } from "typeorm";

/**
 * Keep the externalId that SCIM clients send for the users and groups they provision, so it can
 * be returned and filtered on (#2706).
 */
export class ScimExternalId1796136303452 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn("users", new TableColumn({
      name: "external_id",
      type: "varchar",
      isNullable: true,
    }));
    await queryRunner.addColumn("groups", new TableColumn({
      name: "external_id",
      type: "varchar",
      isNullable: true,
    }));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn("groups", "external_id");
    await queryRunner.dropColumn("users", "external_id");
  }
}
