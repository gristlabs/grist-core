/**
 * Tests for form operations.
 *
 * Tests run in multiple server configurations:
 * - Merged server (home + docs in one process)
 * - Separated servers (home + docworker, requires Redis)
 * - Direct to docworker (requires Redis)
 */

import { addAllScenarios, TestContext } from "test/server/lib/docapi/helpers";
import * as testUtils from "test/server/testUtils";
import { getDatabase } from "test/testUtils";

import axios, { AxiosRequestConfig } from "axios";
import { assert } from "chai";

describe("DocApiForms", function() {
  this.timeout(30000);
  testUtils.setTmpLogLevel("error");

  addAllScenarios(addFormsTests, "docapi-forms");
});

function addFormsTests(getCtx: () => TestContext) {
  async function getPrimarySectionId(docUrl: string, cfg: AxiosRequestConfig, tableId: string) {
    const tablesResp = await axios.get(`${docUrl}/tables/_grist_Tables/records`, cfg);
    assert.equal(tablesResp.status, 200);
    const tableRec = tablesResp.data.records.find((r: any) => r.fields.tableId === tableId);
    assert.ok(tableRec, `table ${tableId} not found`);
    const tableRef = tableRec.id;
    const { rawViewSectionRef, recordCardViewSectionRef } = tableRec.fields;

    const sectionsResp = await axios.get(`${docUrl}/tables/_grist_Views_section/records`, cfg);
    assert.equal(sectionsResp.status, 200);
    const section = sectionsResp.data.records.find((r: any) =>
      r.fields.tableRef === tableRef &&
      r.id !== rawViewSectionRef &&
      r.id !== recordCardViewSectionRef);
    assert.ok(section, `primary section for ${tableId} not found`);
    return section.id as number;
  }

  async function makeForm(docUrl: string, cfg: AxiosRequestConfig, sectionId: number) {
    const resp = await axios.post(`${docUrl}/apply`, [
      ["UpdateRecord", "_grist_Views_section", sectionId, { parentKey: "form" }],
    ], cfg);
    assert.equal(resp.status, 200);
  }

  function refValuesFor(data: any, colId: string): any[] {
    const field = Object.values(data.formFieldsById).find((f: any) => f.colId === colId) as any;
    assert.ok(field, `field ${colId} not found`);
    return (field.refValues as [number, any][]).map(([, value]) => value);
  }

  async function getShareKey(docId: string, linkId: string): Promise<string> {
    const db = await getDatabase();
    const shares = await db.connection.query(
      "select * from shares where doc_id = ? and link_id = ?", [docId, linkId]);
    assert.isAbove(shares.length, 0, `expected a share with linkId ${linkId}`);
    return shares[0].key;
  }

  async function getPageRef(docUrl: string, cfg: AxiosRequestConfig, sectionId: number) {
    const sectionsResp = await axios.get(`${docUrl}/tables/_grist_Views_section/records`, cfg);
    const section = sectionsResp.data.records.find((r: any) => r.id === sectionId);
    assert.ok(section, `section ${sectionId} not found`);
    const pagesResp = await axios.get(`${docUrl}/tables/_grist_Pages/records`, cfg);
    const page = pagesResp.data.records.find((r: any) => r.fields.viewRef === section.fields.parentId);
    assert.ok(page, `page for section ${sectionId} not found`);
    return page.id as number;
  }

  async function setupRefForm(opts: {
    name: string,
    refType: string,
    restrict: "betaRow" | "displayColumn",
  }) {
    const { serverUrl, userApi, chimpy } = getCtx();
    const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
    const docId = await userApi.newDoc({ name: opts.name }, wid);
    const docUrl = `${serverUrl}/api/docs/${docId}`;

    const restriction = opts.restrict === "betaRow" ?
      { colIds: "*", aclFormula: 'user.Access != OWNER and rec.A == "Beta"' } :
      { colIds: "A", aclFormula: "user.Access != OWNER" };
    const resp = await axios.post(`${docUrl}/apply`, [
      ["BulkAddRecord", "Table1", [1, 2, 3], { A: ["Alpha", "Beta", "Gamma"] }],
      ["AddTable", "FormT", [{ id: "Pick", type: opts.refType }]],
      // visibleCol 2 is Table1.A in a fresh doc (manualSort=1, A=2, B=3, C=4).
      ["ModifyColumn", "FormT", "Pick", { visibleCol: 2 }],
      ["AddRecord", "_grist_ACLResources", -1, { tableId: "Table1", colIds: restriction.colIds }],
      ["AddRecord", "_grist_ACLRules", null, {
        resource: -1, aclFormula: restriction.aclFormula, permissionsText: "-R",
      }],
    ], chimpy);
    assert.equal(resp.status, 200);

    const sectionId = await getPrimarySectionId(docUrl, chimpy, "FormT");
    await makeForm(docUrl, chimpy, sectionId);
    await userApi.updateDocPermissions(docId, { users: { "kiwi@getgrist.com": "viewers" } });
    return { serverUrl, docUrl, docId, sectionId };
  }

  async function publishForm(docUrl: string, docId: string, cfg: AxiosRequestConfig, sectionId: number) {
    const pageRef = await getPageRef(docUrl, cfg, sectionId);
    const resp = await axios.post(`${docUrl}/apply`, [
      ["AddRecord", "_grist_Shares", null, { linkId: "x", options: '{"publish": true}' }],
      ["UpdateRecord", "_grist_Views_section", sectionId,
        { parentKey: "form", shareOptions: '{"publish": true, "form": true}' }],
      ["UpdateRecord", "_grist_Pages", pageRef, { shareRef: 1 }],
    ], cfg);
    assert.equal(resp.status, 200);
    return getShareKey(docId, "x");
  }

  describe("GET /docs/{did}/forms/{vsid}", function() {
    it("returns 200 when the form exists", async function() {
      const { serverUrl, userApi, chimpy } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsServe" }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      await makeForm(docUrl, chimpy, sectionId);

      const resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 200);
      assert.equal(resp.data.formTableId, "Table1");
      const colIds = Object.values(resp.data.formFieldsById).map((f: any) => f.colId);
      assert.includeMembers(colIds, ["A", "B", "C"]);
      assert.isString(resp.data.formLayoutSpec);
      assert.isString(resp.data.formTitle);
    });

    it("serves only the fields in the form's layout", async function() {
      const { serverUrl, userApi, chimpy } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsLayout" }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      await makeForm(docUrl, chimpy, sectionId);
      const fieldA = (await axios.post(`${docUrl}/sql`, {
        sql: "select f.id from _grist_Views_section_field f join _grist_Tables_column c on c.id = f.colRef" +
          " where f.parentId = ? and c.colId = 'A'",
        args: [sectionId],
      }, chimpy)).data.records[0].fields.id;
      const layout = { type: "Layout", children: [{ type: "Field", leaf: fieldA }] };
      await axios.post(`${docUrl}/apply`, [
        ["UpdateRecord", "_grist_Views_section", sectionId, { layoutSpec: JSON.stringify(layout) }],
      ], chimpy);

      const resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.deepEqual(Object.values(resp.data.formFieldsById).map((f: any) => f.colId), ["A"]);
    });

    it("returns 404 for non-form sections", async function() {
      const { serverUrl, userApi, chimpy } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsNonForm" }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");

      const resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotFound");
    });

    it("returns 404 when the table cannot accept records", async function() {
      const { serverUrl, userApi, chimpy, nobody, docs } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsLockedTable" }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      await makeForm(docUrl, chimpy, sectionId);
      const key = await publishForm(docUrl, docId, chimpy, sectionId);

      const tablesResp = await axios.get(`${docUrl}/tables/_grist_Tables/records`, chimpy);
      const tableRef = tablesResp.data.records.find((r: any) => r.fields.tableId === "Table1").id;

      // A form over a summary table can never accept a record either. Colref 2 is Table1.A in a
      // fresh doc (manualSort=1, A=2, B=3, C=4).
      const summaryResp = await axios.post(`${docUrl}/apply`, [
        ["CreateViewSection", tableRef, 0, "record", [2], null],
      ], chimpy);
      assert.equal(summaryResp.status, 200);
      const summarySectionId = summaryResp.data.retValues[0].sectionRef;
      await makeForm(docUrl, chimpy, summarySectionId);

      const countRecords = async () => {
        const recordsResp = await axios.get(`${docUrl}/tables/Table1/records`, chimpy);
        assert.equal(recordsResp.status, 200);
        return recordsResp.data.records.length;
      };

      // The published form is served while the table accepts records, via the share and in-doc.
      let resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 200);
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 200);

      // Submitting a form POSTs to this share-scoped endpoint (see FormAPIImpl.createRecord). It
      // accepts a record while the table is unlocked, so the refusal below can't pass vacuously.
      const submitUrl = `${serverUrl}/api/s/${key}/tables/Table1/records`;
      resp = await axios.post(submitUrl, { records: [{ fields: { A: "unlocked" } }] }, nobody);
      assert.equal(resp.status, 200);
      const countBeforeLock = await countRecords();

      // Only the system may set the locked flag, so this goes through a testing hook.
      await docs.testingHooks.applySystemUserActions(docId,
        [["UpdateRecord", "_grist_Tables", tableRef, { locked: true }]]);

      // Both paths now refuse the form, so nobody can fill in records the engine would reject.
      resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotPublished");
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotPublished");

      // Not serving the form is only advisory: the share stays live, so a cached form page or a
      // direct hit still submits. The POST is where the lock has to hold.
      resp = await axios.post(submitUrl, { records: [{ fields: { A: "locked" } }] }, nobody);
      assert.equal(resp.status, 400);
      assert.match(resp.data.error, /lock/i);
      assert.equal(await countRecords(), countBeforeLock);

      // The summary form is refused regardless of the lock.
      resp = await axios.get(`${docUrl}/forms/${summarySectionId}`, chimpy);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotPublished");
    });

    it("returns 404 for forms whose tables viewers cannot read", async function() {
      const { serverUrl, userApi, chimpy, kiwi } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsHiddenTable" }, wid);
      await userApi.updateDocPermissions(docId, { users: { "kiwi@getgrist.com": "viewers" } });
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      await makeForm(docUrl, chimpy, sectionId);

      // Hide Table1 entirely from non-owners.
      let resp = await axios.post(`${docUrl}/apply`, [
        ["AddRecord", "_grist_ACLResources", -1, { tableId: "Table1", colIds: "*" }],
        ["AddRecord", "_grist_ACLRules", null, {
          resource: -1, aclFormula: "user.Access != OWNER", permissionsText: "-R",
        }],
      ], chimpy);
      assert.equal(resp.status, 200);

      // The owner can read the form.
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 200);
      assert.equal(resp.data.formTableId, "Table1");

      // The viewer (who can't read the table) gets a 404 with no leaked metadata.
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, kiwi);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotFound");
      assert.isUndefined(resp.data.formFieldsById);
      assert.isUndefined(resp.data.formTableId);
    });

    it("omits fields whose columns viewers cannot read", async function() {
      const { serverUrl, userApi, chimpy, kiwi } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsHiddenColumn" }, wid);
      await userApi.updateDocPermissions(docId, { users: { "kiwi@getgrist.com": "viewers" } });
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      await makeForm(docUrl, chimpy, sectionId);

      // Hide column B of Table1 from non-owners.
      await axios.post(`${docUrl}/apply`, [
        ["AddRecord", "_grist_ACLResources", -1, { tableId: "Table1", colIds: "B" }],
        ["AddRecord", "_grist_ACLRules", null, {
          resource: -1, aclFormula: "user.Access != OWNER", permissionsText: "-R",
        }],
      ], chimpy);

      // The owner sees all columns, including B.
      let resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 200);
      const ownerColIds = Object.values(resp.data.formFieldsById).map((f: any) => f.colId);
      assert.includeMembers(ownerColIds, ["A", "B", "C"]);

      // The viewer's form omits the hidden column B, but keeps A and C.
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, kiwi);
      assert.equal(resp.status, 200);
      const viewerColIds = Object.values(resp.data.formFieldsById).map((f: any) => f.colId);
      assert.includeMembers(viewerColIds, ["A", "C"]);
      assert.notInclude(viewerColIds, "B");
    });

    it("filters Reference choices by the viewer's row access", async function() {
      const { chimpy, kiwi } = getCtx();
      const { docUrl, sectionId } = await setupRefForm({
        name: "FormsRefValues", refType: "Ref:Table1", restrict: "betaRow",
      });

      // The owner sees every reference choice.
      let resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Beta", "Gamma"]);

      // The viewer cannot see the hidden Beta row, so it's absent from the choices.
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, kiwi);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Gamma"]);
    });

    it("filters ReferenceList choices by the viewer's row access", async function() {
      const { chimpy, kiwi } = getCtx();
      const { docUrl, sectionId } = await setupRefForm({
        name: "FormsRefListValues", refType: "RefList:Table1", restrict: "betaRow",
      });

      // The owner sees every reference choice.
      let resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Beta", "Gamma"]);

      // The viewer cannot see the hidden Beta row, so it's absent from the choices.
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, kiwi);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Gamma"]);
    });

    it("filters Reference choices when the display column is hidden", async function() {
      const { chimpy, kiwi } = getCtx();
      const { docUrl, sectionId } = await setupRefForm({
        name: "FormsRefHiddenDisplay", refType: "Ref:Table1", restrict: "displayColumn",
      });

      // The owner sees every reference choice.
      let resp = await axios.get(`${docUrl}/forms/${sectionId}`, chimpy);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Beta", "Gamma"]);

      // The viewer cannot read the displayed column, so the choices censor to empty (the
      // visibleCol metadata is blanked, so no display value can be resolved).
      resp = await axios.get(`${docUrl}/forms/${sectionId}`, kiwi);
      assert.equal(resp.status, 200);
      assert.isEmpty(refValuesFor(resp.data, "Pick"));
    });
  });

  describe("GET /s/{key}/forms/{vsid}", function() {
    async function setupFormShare(opts: {
      name: string,
      sectionShareOptions: string,
      shareOptions: string,
      linkPage?: boolean,
    }) {
      const { serverUrl, userApi, chimpy } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: opts.name }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;

      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      const actions: any[] = [
        ["AddRecord", "_grist_Shares", null, {
          linkId: "x", options: opts.shareOptions,
        }],
        ["UpdateRecord", "_grist_Views_section", sectionId, {
          parentKey: "form",
          shareOptions: opts.sectionShareOptions,
        }],
      ];
      if (opts.linkPage !== false) {
        actions.push(["UpdateRecord", "_grist_Pages", 1, { shareRef: 1 }]);
      }
      const resp = await axios.post(`${docUrl}/apply`, actions, chimpy);
      assert.equal(resp.status, 200);

      const key = await getShareKey(docId, "x");
      return { serverUrl, docUrl, sectionId, key };
    }

    it("returns 200 when the form is published", async function() {
      const { nobody } = getCtx();
      const { serverUrl, sectionId, key } = await setupFormShare({
        name: "FormsShareServe",
        sectionShareOptions: '{"publish": true, "form": true}',
        shareOptions: '{"publish": true}',
      });

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 200);
      assert.equal(resp.data.formTableId, "Table1");
      const colIds = Object.values(resp.data.formFieldsById).map((f: any) => f.colId);
      assert.includeMembers(colIds, ["A", "B", "C"]);
    });

    it("does not let a form-share visitor manage the document", async function() {
      const { nobody, chimpy } = getCtx();
      const { serverUrl, docUrl, key } = await setupFormShare({
        name: "FormsShareForceReload",
        sectionShareOptions: '{"publish": true, "form": true}',
        shareOptions: '{"publish": true}',
      });
      // A published share resolves to editor access, but maintenance is refused to the public.
      const asPublic = await axios.post(`${serverUrl}/api/s/${key}/force-reload`, null,
        { ...nobody, validateStatus: () => true });
      assert.equal(asPublic.status, 403);
      // The owner may still reload.
      const asOwner = await axios.post(`${docUrl}/force-reload`, null, chimpy);
      assert.equal(asOwner.status, 200);
    });

    it("returns 404 when the form is not published", async function() {
      const { nobody } = getCtx();
      const { serverUrl, sectionId, key } = await setupFormShare({
        name: "FormsShareSectionUnpublished",
        sectionShareOptions: '{"publish": false, "form": true}',
        shareOptions: '{"publish": true}',
      });

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotPublished");
    });

    it("returns 404 when the share is not published", async function() {
      const { nobody } = getCtx();
      const { serverUrl, sectionId, key } = await setupFormShare({
        name: "FormsShareShareUnpublished",
        sectionShareOptions: '{"publish": true, "form": true}',
        shareOptions: '{"publish": false}',
      });

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotPublished");
    });

    it("returns 404 when the section is not a form", async function() {
      const { nobody } = getCtx();
      const { serverUrl, sectionId, key } = await setupFormShare({
        name: "FormsShareNotForm",
        sectionShareOptions: '{"publish": true, "form": false}',
        shareOptions: '{"publish": true}',
      });

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotFound");
    });

    it("returns 404 when the section does not exist", async function() {
      const { nobody } = getCtx();
      const { serverUrl, sectionId, key } = await setupFormShare({
        name: "FormsShareUnknownSection",
        sectionShareOptions: '{"publish": true, "form": true}',
        shareOptions: '{"publish": true}',
      });

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId + 99999}`, nobody);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotFound");
    });

    it("returns 404 when the form is not linked to a share", async function() {
      const { nobody } = getCtx();
      const { serverUrl, sectionId, key } = await setupFormShare({
        name: "FormsSharePageUnlinked",
        sectionShareOptions: '{"publish": true, "form": true}',
        shareOptions: '{"publish": true}',
        linkPage: false,
      });

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotFound");
    });

    it("returns 404 when the share key belongs to a different form", async function() {
      const { serverUrl, userApi, chimpy, nobody } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsShareLinkMismatch" }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");

      // "x" is unlinked (its key is used for the request), "y" is linked to the form.
      await axios.post(`${docUrl}/apply`, [
        ["AddRecord", "_grist_Shares", null, { linkId: "x", options: '{"publish": true}' }],
        ["AddRecord", "_grist_Shares", null, { linkId: "y", options: '{"publish": true}' }],
        ["UpdateRecord", "_grist_Views_section", sectionId,
          { parentKey: "form", shareOptions: '{"publish": true, "form": true}' }],
        ["UpdateRecord", "_grist_Pages", 1, { shareRef: 2 }],
      ], chimpy);
      const key = await getShareKey(docId, "x");

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 404);
      assert.equal(resp.data.details?.code, "FormNotFound");
    });

    it("reads Reference choices a row rule hides from viewers", async function() {
      const { chimpy, nobody } = getCtx();
      const { serverUrl, docUrl, docId, sectionId } = await setupRefForm({
        name: "FormsShareRefRow", refType: "Ref:Table1", restrict: "betaRow",
      });
      const key = await publishForm(docUrl, docId, chimpy, sectionId);

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Beta", "Gamma"]);
    });

    it("reads ReferenceList choices a row rule hides from viewers", async function() {
      const { chimpy, nobody } = getCtx();
      const { serverUrl, docUrl, docId, sectionId } = await setupRefForm({
        name: "FormsShareRefListRow", refType: "RefList:Table1", restrict: "betaRow",
      });
      const key = await publishForm(docUrl, docId, chimpy, sectionId);

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Beta", "Gamma"]);
    });

    it("reads a form field a column rule hides from viewers", async function() {
      const { serverUrl, userApi, chimpy, nobody } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name: "FormsShareHiddenColumn" }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      const key = await publishForm(docUrl, docId, chimpy, sectionId);

      // Hide column B from non-owners.
      await axios.post(`${docUrl}/apply`, [
        ["AddRecord", "_grist_ACLResources", -1, { tableId: "Table1", colIds: "B" }],
        ["AddRecord", "_grist_ACLRules", null, {
          resource: -1, aclFormula: "user.Access != OWNER", permissionsText: "-R",
        }],
      ], chimpy);

      const formResp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(formResp.status, 200);
      const colIds = Object.values(formResp.data.formFieldsById).map((f: any) => f.colId);
      assert.includeMembers(colIds, ["A", "B", "C"]);
    });

    it("reads Reference choices whose display column a column rule hides", async function() {
      const { chimpy, nobody } = getCtx();
      const { serverUrl, docUrl, docId, sectionId } = await setupRefForm({
        name: "FormsShareRefColumn", refType: "Ref:Table1", restrict: "displayColumn",
      });
      const key = await publishForm(docUrl, docId, chimpy, sectionId);

      const resp = await axios.get(`${serverUrl}/api/s/${key}/forms/${sectionId}`, nobody);
      assert.equal(resp.status, 200);
      assert.sameMembers(refValuesFor(resp.data, "Pick"), ["Alpha", "Beta", "Gamma"]);
    });
  });

  describe("POST /s/{key}/tables/{table}", function() {
    const longText = "x".repeat(50);

    /** Set the "Maximum characters" of a field on the form over Table1. */
    async function setFormTextMaximumLength(
      docUrl: string, cfg: AxiosRequestConfig, sectionId: number, colId: string, maximum: number,
    ) {
      const sectionsResp = await axios.get(`${docUrl}/tables/_grist_Views_section/records`, cfg);
      const section = sectionsResp.data.records.find((r: any) => r.id === sectionId);
      assert.ok(section, `section ${sectionId} not found`);

      const columnsResp = await axios.get(`${docUrl}/tables/_grist_Tables_column/records`, cfg);
      const column = columnsResp.data.records.find((r: any) =>
        r.fields.colId === colId && r.fields.parentId === section.fields.tableRef);
      assert.ok(column, `column ${colId} not found`);

      const fieldsResp = await axios.get(`${docUrl}/tables/_grist_Views_section_field/records`, cfg);
      const field = fieldsResp.data.records.find((r: any) =>
        r.fields.parentId === sectionId && r.fields.colRef === column.id);
      assert.ok(field, `field for ${colId} not found`);

      const resp = await axios.post(`${docUrl}/apply`, [
        ["UpdateRecord", "_grist_Views_section_field", field.id, {
          widgetOptions: JSON.stringify({ formTextMaximumLength: maximum }),
        }],
      ], cfg);
      assert.equal(resp.status, 200);
    }

    /** Publish a form over Table1, optionally with a maximum length on column A. */
    async function setupFormWithMaximum(name: string, maximum?: number) {
      const { serverUrl, userApi, chimpy } = getCtx();
      const wid = (await userApi.getOrgWorkspaces("current")).find(w => w.name === "Private")!.id;
      const docId = await userApi.newDoc({ name }, wid);
      const docUrl = `${serverUrl}/api/docs/${docId}`;
      const sectionId = await getPrimarySectionId(docUrl, chimpy, "Table1");
      await makeForm(docUrl, chimpy, sectionId);
      const key = await publishForm(docUrl, docId, chimpy, sectionId);
      if (maximum !== undefined) {
        await setFormTextMaximumLength(docUrl, chimpy, sectionId, "A", maximum);
      }
      return { serverUrl, docUrl, sectionId, key };
    }

    function submitUrlFor(serverUrl: string, key: string) {
      return `${serverUrl}/api/s/${key}/tables/Table1/records?utm_source=grist-forms`;
    }

    async function countRecords(docUrl: string, cfg: AxiosRequestConfig) {
      const resp = await axios.get(`${docUrl}/tables/Table1/records`, cfg);
      assert.equal(resp.status, 200);
      return resp.data.records.length;
    }

    it("refuses text longer than the field's maximum characters", async function() {
      const { chimpy, nobody } = getCtx();
      const { serverUrl, docUrl, key } = await setupFormWithMaximum("FormsMaxLengthRefused", 5);
      const before = await countRecords(docUrl, chimpy);

      const resp = await axios.post(submitUrlFor(serverUrl, key), {
        records: [{ fields: { A: longText } }],
      }, nobody);
      assert.equal(resp.status, 400);
      assert.equal(resp.data.details?.code, "FormValueTooLong");
      assert.equal(resp.data.details?.formValueTooLong?.maximum, 5);
      assert.equal(resp.data.details?.formValueTooLong?.length, longText.length);
      assert.match(resp.data.error, /allows at most 5/);

      // The refused submission wrote nothing.
      assert.equal(await countRecords(docUrl, chimpy), before);
    });

    it("accepts text at the maximum, and text of any length without a maximum", async function() {
      const { nobody } = getCtx();

      let form = await setupFormWithMaximum("FormsMaxLengthAccepted", 5);
      let resp = await axios.post(submitUrlFor(form.serverUrl, form.key), {
        records: [{ fields: { A: "abcde" } }],
      }, nobody);
      assert.equal(resp.status, 200);

      form = await setupFormWithMaximum("FormsNoMaxLength");
      resp = await axios.post(submitUrlFor(form.serverUrl, form.key), {
        records: [{ fields: { A: longText } }],
      }, nobody);
      assert.equal(resp.status, 200);
    });

    it("does not apply a form's maximum to writes through the document API", async function() {
      const { chimpy } = getCtx();
      const { docUrl } = await setupFormWithMaximum("FormsMaxLengthDocApi", 5);

      const resp = await axios.post(`${docUrl}/tables/Table1/records`, {
        records: [{ fields: { A: longText } }],
      }, chimpy);
      assert.equal(resp.status, 200);
    });

    it("checks column-oriented records written through the form share", async function() {
      const { chimpy, nobody } = getCtx();
      const { serverUrl, docUrl, key } = await setupFormWithMaximum("FormsMaxLengthBulk", 5);
      const before = await countRecords(docUrl, chimpy);

      const resp = await axios.post(`${serverUrl}/api/s/${key}/tables/Table1/data`, {
        A: [longText],
      }, nobody);
      assert.equal(resp.status, 400);
      assert.equal(resp.data.details?.code, "FormValueTooLong");
      assert.equal(await countRecords(docUrl, chimpy), before);

      const okResp = await axios.post(`${serverUrl}/api/s/${key}/tables/Table1/data`, {
        A: ["abc"],
      }, nobody);
      assert.equal(okResp.status, 200);
      assert.equal(await countRecords(docUrl, chimpy), before + 1);
    });
  });
}
