import { nativeValues } from "app/gen-server/lib/values";

import { MigrationInterface, QueryRunner, TableColumn } from "typeorm";

export class UserSessionResetAt1796140536190 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn("users", new TableColumn({
      name: "session_reset_at",
      type: nativeValues.dateTimeType,
      isNullable: true,
    }));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn("users", "session_reset_at");
  }
}
