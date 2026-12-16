import { getDocWorkerMap } from "app/gen-server/lib/DocWorkerMap";
import { IMemoryLoadEstimator } from "app/server/lib/DocManager";
import { Deps, DocWorkerLoadTracker } from "app/server/lib/DocWorkerLoadTracker";
import { DocWorkerInfo, IDocWorkerMap } from "app/server/lib/DocWorkerMap";
import { gristDocWorkerLoadRatio, gristDocWorkerMemoryUsedBytes } from "app/server/lib/metrics";

import fs from "node:fs/promises";

import { assert } from "chai";
import sinon from "sinon";
import tmp from "tmp-promise";

describe("DocWorkerLoadTracker", function() {
  let docWorkerLoadTracker: DocWorkerLoadTracker;
  let docWorkerMap: IDocWorkerMap;
  let getTotalMemoryUsedStub: sinon.SinonStub;
  const sandbox = sinon.createSandbox();
  const originalDeps = { ...Deps };
  const docWorkerInfoMap: DocWorkerInfo = {
    id: "some-id",
    internalUrl: "http://grist-internal/dw/10.0.0.2/some-path",
    publicUrl: "https://grist-public/some-path",
  };

  before(function() {
    docWorkerMap = getDocWorkerMap();
  });

  beforeEach(function() {
    getTotalMemoryUsedStub = sandbox.stub();
    const docManagerMock: IMemoryLoadEstimator = {
      getTotalMemoryUsedMB: getTotalMemoryUsedStub,
    };

    docWorkerLoadTracker = new DocWorkerLoadTracker(
      docWorkerInfoMap,
      docWorkerMap,
      docManagerMock,
    );
    docWorkerLoadTracker.stop();
  });

  afterEach(function() {
    Object.assign(Deps, originalDeps);
    sandbox.restore();
  });

  describe("getLoad()", function() {
    let cleanupFiles: (() => void)[] = [];
    const registerCleanup = (cleanup: () => Promise<void>) => cleanupFiles.push(cleanup);

    afterEach(function() {
      for (const cleanup of cleanupFiles) {
        cleanup();
      }
      cleanupFiles = [];
    });

    async function mockValueInFile(
      depsProperty: "docWorkerUsedMemoryBytesPath" | "docWorkerMaxMemoryBytesPath",
      value: number | string | undefined): Promise<void> {
      if (value !== undefined) {
        const { path, cleanup } = await tmp.file();
        registerCleanup(cleanup);
        Deps[depsProperty] = path;
        await fs.writeFile(path, value.toString(), "utf-8");
      } else {
        Deps[depsProperty] = undefined;
      }
    }

    const bytesToMb = (val: number) => val * (1024 ** 2);

    for (const ctx of [{
      itMsg: "should retrieve max memory using GRIST_DOC_WORKER_MAX_MEMORY_MB in priority",
      setup() {
        Deps.docWorkerMaxMemoryMBForcedValue = 1024;
      },
      maxFromFile: bytesToMb(512),
      usedFromFile: bytesToMb(128),
      result: 128 / 1024,
    }, {
      itMsg: "should otherwise retrieve max memory using GRIST_DOC_WORKER_MAX_MEMORY_BYTES_PATH",
      maxFromFile: bytesToMb(512),
      usedFromFile: bytesToMb(128),
      result: 128 / 512,
    }, {
      itMsg: 'should consider value "max" in GRIST_DOC_WORKER_MAX_MEMORY_BYTES_PATH as Infinite',
      maxFromFile: "max",
      usedFromFile: bytesToMb(128),
      result: 0,
    }, {
      itMsg: "should consider having no load when no maximum is defined",
      usedFromFile: bytesToMb(128),
      result: 0,
    }, {
      itMsg: "should let the DocManager compute an estimation of the memory used when " +
        "GRIST_DOC_WORKER_USED_MEMORY_BYTES_PATH is not provided",
      setup() {
        getTotalMemoryUsedStub.returns(128);
      },
      maxFromFile: bytesToMb(512),
      result: 128 / 512,
    }]) {
      it(ctx.itMsg, async function() {
        ctx.setup?.();
        await Promise.all([
          mockValueInFile("docWorkerUsedMemoryBytesPath", ctx.usedFromFile),
          mockValueInFile("docWorkerMaxMemoryBytesPath", ctx.maxFromFile),
        ]);

        assert.equal(await docWorkerLoadTracker.getLoad(), ctx.result);
      });
    }

    it("should reject when the memory usage read from a file is not a number", async function() {
      await Promise.all([
        mockValueInFile("docWorkerUsedMemoryBytesPath", "Yikes, not a number"),
        mockValueInFile("docWorkerMaxMemoryBytesPath", bytesToMb(1024)),
      ]);
      getTotalMemoryUsedStub.returns(512);

      await assert.isRejected(docWorkerLoadTracker.getLoad(), /Unexpected value .* found in file.*Yikes/);
    });

    it("should reject when the max memory available is specified but cannot be read", async function() {
      await mockValueInFile("docWorkerUsedMemoryBytesPath", bytesToMb(512));
      Deps.docWorkerMaxMemoryBytesPath = "/this/path/leads/nowhere";

      await assert.isRejected(docWorkerLoadTracker.getLoad(), /ENOENT/);
    });
  });

  describe("interval runner", function() {
    let readLoadStub: sinon.SinonStub;
    let setWorkerLoadStub: sinon.SinonStub;
    let recordWorkerAliveStub: sinon.SinonStub;
    let isWorkerRegisteredStub: sinon.SinonStub;
    let addWorkerStub: sinon.SinonStub;
    let setWorkerAvailabilityStub: sinon.SinonStub;
    let logErrorStub: sinon.SinonStub;
    beforeEach(function() {
      readLoadStub = sandbox.stub(docWorkerLoadTracker as any, "_readLoad")
        .resolves({ loadRatio: 0, memoryUsedMB: 0, memoryTotalMB: Infinity });
      setWorkerLoadStub = sandbox.stub(docWorkerMap, "setWorkerLoad").resolves(undefined);
      recordWorkerAliveStub = sandbox.stub(docWorkerMap, "recordWorkerAlive").resolves(undefined);
      isWorkerRegisteredStub = sandbox.stub(docWorkerMap, "isWorkerRegistered").resolves(true);
      addWorkerStub = sandbox.stub(docWorkerMap, "addWorker").resolves(undefined);
      setWorkerAvailabilityStub = sandbox.stub(docWorkerMap, "setWorkerAvailability").resolves(undefined);
      logErrorStub = sandbox.stub(docWorkerLoadTracker["_log"], "error").returns(undefined);
    });

    const triggerTimer = () => docWorkerLoadTracker["_interval"]["_onTimeoutTriggered"]();

    it("should update the worker load when the timer is triggered", async function() {
      readLoadStub.resolves({ loadRatio: 0.42, memoryUsedMB: 168, memoryTotalMB: 400 });
      await triggerTimer();
      assert.equal(setWorkerLoadStub.callCount, 1,
        "setWorkerLoad should have been called to update the load value");
      // The word that a worker is running rides along with its load, rather than costing a call
      // of its own.
      assert.deepEqual(setWorkerLoadStub.firstCall.args,
        [docWorkerInfoMap, 0.42]);
      assert.equal(recordWorkerAliveStub.callCount, 0);
      assert.deepEqual((await gristDocWorkerLoadRatio.get()).values.map(v => v.value), [0.42]);
      assert.deepEqual((await gristDocWorkerMemoryUsedBytes.get()).values.map(v => v.value),
        [168 * 1024 ** 2]);
    });

    it("should log an error when the worker load cannot be computed", async function() {
      const error = new Error("an error");
      readLoadStub.rejects(error);
      await triggerTimer();
      assert.equal(setWorkerLoadStub.callCount, 0, "setWorkerLoad should not have been called");
      assert.include(logErrorStub.firstCall.args, error, "the error should have been logged");
      // Still running, whatever its memory files say. A worker that cannot measure itself must
      // not read as one that has stopped, which is an invitation to deregister it.
      assert.deepEqual(recordWorkerAliveStub.firstCall?.args, [docWorkerInfoMap.id]);
    });

    it("should put a worker that has left the worker pool back into it", async function() {
      isWorkerRegisteredStub.resolves(false);

      await triggerTimer();

      assert.deepEqual(addWorkerStub.firstCall?.args, [docWorkerInfoMap]);
      assert.deepEqual(setWorkerAvailabilityStub.firstCall?.args, [docWorkerInfoMap.id, true]);
      assert.equal(setWorkerLoadStub.callCount, 1);
      sinon.assert.callOrder(addWorkerStub, setWorkerAvailabilityStub, setWorkerLoadStub);
    });

    it("should leave a worker that is still in the worker pool alone", async function() {
      await triggerTimer();

      assert.equal(addWorkerStub.callCount, 0);
      assert.equal(setWorkerAvailabilityStub.callCount, 0);
      assert.equal(setWorkerLoadStub.callCount, 1);
    });

    it("should put a worker back even when it cannot measure its load", async function() {
      isWorkerRegisteredStub.resolves(false);
      const error = new Error("an error");
      readLoadStub.rejects(error);

      await triggerTimer();

      assert.equal(addWorkerStub.callCount, 1);
      assert.equal(setWorkerAvailabilityStub.callCount, 1);
      assert.equal(setWorkerLoadStub.callCount, 0);
      assert.deepEqual(recordWorkerAliveStub.firstCall?.args, [docWorkerInfoMap.id]);
    });
  });
});
