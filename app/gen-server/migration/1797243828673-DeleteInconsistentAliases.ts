import { MigrationInterface, QueryRunner } from "typeorm";

export class DeleteInconsistentAliases1797243828673 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // Prior to this commit https://github.com/gristlabs/grist-core/commit/1fc1db20ce
    // documents could be moved to another org, but the aliases remained due to the bug fixed by this commit.
    // This migration is meant to remove any aliases linked to a document and an org unrelated to the document,
    // assuming this inconsistency is due to this bug and given a doc_id is always unique (it is an UUID on production).
    await queryRunner.query(`
      DELETE FROM aliases
      WHERE EXISTS(
        SELECT 1
        FROM docs JOIN workspaces ON docs.workspace_id = workspaces.id
        WHERE docs.id = aliases.doc_id AND workspaces.org_id <> aliases.org_id
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Nothing to do
  }
}
