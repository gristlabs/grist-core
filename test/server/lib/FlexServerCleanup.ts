import { TestServer } from "test/gen-server/apiUtils";
import * as testUtils from "test/server/testUtils";

import { assert } from "chai";

describe("FlexServerCleanup", function() {
  testUtils.setTmpLogLevel("error");

  it("should remove its process listeners when closed", async function() {
    const oldEnv = new testUtils.EnvironmentSnapshot();
    const listenersBefore = process.listenerCount("uncaughtException");
    try {
      process.env.TYPEORM_DATABASE = ":memory:";
      const server = new TestServer(this);
      await server.start();
      await server.stop();
    } finally {
      oldEnv.restore();
    }
    assert.equal(process.listenerCount("uncaughtException"), listenersBefore);
  });
});
