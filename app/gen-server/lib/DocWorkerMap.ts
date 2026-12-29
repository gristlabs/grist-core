import { MapWithTTL } from "app/common/AsyncCreate";
import { isAffirmative } from "app/common/gutil";
import {
  DocStatus, DocWorkerInfo, DocWorkerRegistration, IDocWorkerMap,
} from "app/server/lib/DocWorkerMap";
import { readLoadIntervalMs } from "app/server/lib/docWorkerSettings";
import log from "app/server/lib/log";
import { checkPermitKey, formatPermitKey, IPermitStore, Permit } from "app/server/lib/Permit";

import { promisifyAll } from "bluebird";
import chunk from "lodash/chunk";
import { createClient, Multi, RedisClient } from "redis";
import Redlock from "redlock";
import { v4 as uuidv4 } from "uuid";

promisifyAll(RedisClient.prototype);
promisifyAll(Multi.prototype);

// Max time for which we will hold a lock, by default.  In milliseconds.
const LOCK_TIMEOUT = 3000;

// How long do checksums stored in redis last.  In milliseconds.
// Should be long enough to allow S3 to reach consistency with very high probability.
// Consistency failures shorter than this interval will be detectable, failures longer
// than this interval will not be detectable.
const CHECKSUM_TTL_MSEC = 24 * 60 * 60 * 1000;  // 24 hours

// How long do permits stored in redis last, in milliseconds.
const PERMIT_TTL_MSEC = 1 * 60 * 1000;  // 1 minute

// Default doc worker group.
const DEFAULT_GROUP = "default";

// Documents cleared per round trip when retiring a worker.
const UNLINK_BATCH = 500;

// How many times to retry claiming a document before giving up.
const ASSIGN_ATTEMPTS = 10;

// Claims a document for a worker, failing if it is already claimed by a live worker.
// A stale claim left by a removed or restarted worker is replaced.
// KEYS: doc hash, doc checksum, worker's doc set, worker contact hash.
// ARGV: worker contact json, doc id, checksum ttl in seconds.
export const CLAIM_SCRIPT = `
local function incarnation(value)
  if value == nil or value == false or value == cjson.null then
    return ""
  end
  return value
end

local function currentClaim(workerJson)
  local ok, info = pcall(cjson.decode, workerJson)
  if not ok or not info.id then
    return false
  end
  local workerKey = "worker-" .. info.id
  if redis.call("EXISTS", workerKey) == 0 then
    return false
  end
  local current = redis.call("HGET", workerKey, "incarnation")
  return incarnation(current) == incarnation(info.incarnation)
end

if redis.call("EXISTS", KEYS[4]) == 0 then
  return {-1}
end
local candidate = cjson.decode(ARGV[1])
if incarnation(redis.call("HGET", KEYS[4], "incarnation")) ~= incarnation(candidate.incarnation) then
  return {-1}
end
if redis.call("EXISTS", KEYS[1]) == 1 then
  local existing = redis.call("HGET", KEYS[1], "docWorker")
  if existing and currentClaim(existing) then
    return {0}
  end
end
local checksum = redis.call("GET", KEYS[2]) or "null"
redis.call("HSET", KEYS[1], "docWorker", ARGV[1], "isActive", "true")
redis.call("SETEX", KEYS[2], ARGV[3], checksum)
redis.call("SADD", KEYS[3], ARGV[2])
return {1, checksum}
`;

// Reads a document's assignment, leaving it lapsed if its worker is gone or has restarted.
// KEYS: doc hash, doc checksum.
const GET_DOC_SCRIPT = `
local function incarnation(value)
  if value == nil or value == false or value == cjson.null then
    return ""
  end
  return value
end

local workerJson = redis.call("HGET", KEYS[1], "docWorker")
local isActive = redis.call("HGET", KEYS[1], "isActive")
local checksum = redis.call("GET", KEYS[2])
if not workerJson then
  return {0, checksum or "", "", ""}
end
local ok, info = pcall(cjson.decode, workerJson)
if not ok or not info.id then
  return {0, checksum or "", "", ""}
end
local workerKey = "worker-" .. info.id
if redis.call("EXISTS", workerKey) == 0 then
  return {0, checksum or "", "", ""}
end
local current = redis.call("HGET", workerKey, "incarnation")
if incarnation(current) ~= incarnation(info.incarnation) then
  return {0, checksum or "", "", ""}
end
return {1, checksum or "", workerJson, isActive or ""}
`;

// Clears a retired worker's documents, leaving any that have been assigned elsewhere or
// reassigned to another incarnation of the same worker id.
// KEYS: doc hashes. ARGV: worker id, worker incarnation.
export const FREE_SCRIPT = `
local function incarnation(value)
  if value == nil or value == false or value == cjson.null then
    return ""
  end
  return value
end

local freed = 0
for i = 1, #KEYS do
  local info = redis.call("HGET", KEYS[i], "docWorker")
  if info then
    local ok, decoded = pcall(cjson.decode, info)
    if ok and decoded.id == ARGV[1] and incarnation(decoded.incarnation) == ARGV[2] then
      redis.call("UNLINK", KEYS[i])
      freed = freed + 1
    end
  end
end
return freed
`;

// How long a worker's word that it is running lasts, kept here rather than taken from callers,
// the claim being this map's to keep. Several turns of the timer that reports it, since a worker
// briefly too busy to report has not gone anywhere. Read when needed rather than at load, since
// settings are not in place until a server starts.
function _aliveTtlSeconds(): number {
  return Math.ceil(readLoadIntervalMs() * 5 / 1000);
}

/**
 * Read one reply out of a pipeline's results. A failed command leaves an Error in the array where
 * its reply would have been, which a positional read would otherwise take for a value.
 */
function reply(value: unknown): unknown {
  return value instanceof Error ? null : value;
}

class DummyDocWorkerMap implements IDocWorkerMap {
  private _worker?: DocWorkerInfo;
  private _available: boolean = false;
  private _elections = new MapWithTTL<string, string>(1);  // default ttl never used
  private _permitStores = new Map<string, IPermitStore>();

  public async getDocWorker(docId: string) {
    if (!this._worker) { throw new Error("no workers"); }
    return { docMD5: "unknown", docWorker: this._worker, isActive: true };
  }

  public async assignDocWorker(docId: string) {
    if (!this._worker || !this._available) { throw new Error("no workers"); }
    return { docMD5: "unknown", docWorker: this._worker, isActive: true };
  }

  public async getDocWorkerOrAssign(docId: string, workerId: string): Promise<DocStatus> {
    if (!this._worker || !this._available) { throw new Error("no workers"); }
    if (this._worker.id !== workerId) { throw new Error("worker not known"); }
    return { docMD5: "unknown", docWorker: this._worker, isActive: true };
  }

  public async updateDocStatus(docId: string, checksum: string) {
    // nothing to do
  }

  public async addWorker(info: DocWorkerInfo): Promise<void> {
    this._worker = info;
  }

  public async removeWorker(workerId: string, incarnation?: string): Promise<number | null> {
    if (incarnation !== undefined &&
      (this._worker?.id !== workerId || this._worker.incarnation !== incarnation)) { return null; }
    this._worker = undefined;
    return 0;
  }

  public async getRegisteredWorkers(): Promise<DocWorkerRegistration[]> {
    // Nothing registers anywhere without Redis, and callers check for it before asking.
    throw new Error("getRegisteredWorkers is not answerable without redis");
  }

  public async getRegisteredWorkerCount(): Promise<number> {
    return this._worker ? 1 : 0;
  }

  public async setWorkerAvailability(workerId: string, available: boolean): Promise<void> {
    this._available = available;
  }

  public async setWorkerLoad(workerInfo: DocWorkerInfo, load: number): Promise<void> {
    // nothing to do
  }

  public async recordWorkerAlive(workerId: string): Promise<void> {
    // nothing to do
  }

  public async isWorkerAlive(workerId: string): Promise<boolean> {
    // The only worker there is, and it is this process, which is running.
    return this._worker?.id === workerId;
  }

  public async isWorkerRegistered(workerInfo: DocWorkerInfo): Promise<boolean> {
    return Promise.resolve(true);
  }

  public async releaseAssignment(workerId: string, docId: string): Promise<void> {
    // nothing to do
  }

  public async getAssignments(workerId: string): Promise<string[]> {
    return [];
  }

  public getPermitStore(prefix: string, defaultTtlMs?: number): IPermitStore {
    let store = this._permitStores.get(prefix);
    if (store) { return store; }
    const _permits = new MapWithTTL<string, string>(defaultTtlMs || PERMIT_TTL_MSEC);
    store = {
      async setPermit(permit: Permit, ttlMs?: number): Promise<string> {
        const key = formatPermitKey(uuidv4(), prefix);
        if (ttlMs) {
          _permits.setWithCustomTTL(key, JSON.stringify(permit), ttlMs);
        } else {
          _permits.set(key, JSON.stringify(permit));
        }
        return key;
      },
      async getPermit(key: string): Promise<Permit | null> {
        const result = _permits.get(key);
        return result ? JSON.parse(result) : null;
      },
      async removePermit(key: string): Promise<void> {
        _permits.delete(key);
      },
      async close(): Promise<void> {
        _permits.clear();
      },
      getKeyPrefix() {
        return formatPermitKey("", prefix);
      },
    };
    this._permitStores.set(prefix, store);
    return store;
  }

  public async close(): Promise<void> {
    await Promise.all([...this._permitStores.values()].map(store => store.close()));
    this._permitStores.clear();
    this._elections.clear();
  }

  public async getElection(name: string, durationInMs: number): Promise<string | null> {
    if (this._elections.get(name)) { return null; }
    const key = uuidv4();
    this._elections.setWithCustomTTL(name, key, durationInMs);
    return key;
  }

  public async removeElection(name: string, electionKey: string): Promise<void> {
    if (this._elections.get(name) === electionKey) {
      this._elections.delete(name);
    }
  }

  public async updateChecksum(family: string, key: string, checksum: string) {
    // nothing to do
  }

  public async getChecksum(family: string, key: string) {
    return null;
  }

  public async getWorkerGroup(workerId: string): Promise<string | null> {
    return null;
  }

  public async getDocGroup(docId: string): Promise<string | null> {
    return null;
  }

  public async updateDocGroup(docId: string, docGroup: string): Promise<void> {
    // nothing to do
  }

  public async removeDocGroup(docId: string): Promise<void> {
    // nothing to do
  }

  public getRedisClient() {
    return null;
  }
}

/**
 * Manage the relationship between document and workers.  Backed by Redis.
 * Can also assign workers to "groups" for serving particular documents.
 * Keys used:
 *   workers - the set of known active workers, identified by workerId
 *   workers-available - the set of workers available for assignment (a subset of the workers set)
 *   workers-available-{group} - the set of workers available for a given group
 *   workers-available-by-load-{group} - the set of workers available for a given group, sorted by load
 *   worker-{workerId} - a hash of contact information for a worker
 *   worker-{workerId}-docs - a set of docs assigned to a worker, identified by docId
 *   worker-{workerId}-group - if set, marks the worker as serving a particular group
 *   worker-{workerId}-alive - the worker's word that it is running, expiring if it stops saying
 *   doc-${docId} - a hash containing (JSON serialized) DocStatus fields, other than docMD5.
 *   doc-${docId}-checksum - the docs docMD5, or 'null' if docMD5 is null
 *   doc-${docId}-group - if set, marks the doc as to be served by workers in a given group
 *   workers-lock - a lock used when working with the list of workers
 *
 * Assignments of documents to workers can end abruptly at any time.  Clients
 * should be prepared to retry if a worker is not responding or denies that a document
 * is assigned to it.
 *
 * A worker serves a particular group when it is told to, with GRIST_WORKER_GROUP, and otherwise
 * serves the group called "default".
 */
export class DocWorkerMap implements IDocWorkerMap {
  private _client: RedisClient;
  private _clients: RedisClient[];
  private _redlock: Redlock;

  constructor(_clients?: RedisClient[], private _options?: {
    permitMsec?: number
  }) {
    this._clients = _clients || [createClient(process.env.REDIS_URL)];
    this._redlock = new Redlock(this._clients);
    this._client = this._clients[0]!;
    this._client.on("error", err => log.warn(`DocWorkerMap: redisClient error`, String(err)));
    this._client.on("end", () => log.warn(`DocWorkerMap: redisClient connection closed`));
    this._client.on("reconnecting", () => log.warn(`DocWorkerMap: redisClient reconnecting`));
  }

  public async addWorker(info: DocWorkerInfo): Promise<void> {
    log.info(`DocWorkerMap.addWorker ${info.id}`);
    const lock = await this._redlock.lock("workers-lock", LOCK_TIMEOUT);
    try {
      // Make a worker-{workerId} key with contact info.
      await this._client.hmsetAsync(`worker-${info.id}`, info);
      // Add this worker to set of workers (but don't make it available for work yet).
      await this._client.saddAsync("workers", info.id);

      if (info.group) {
        // Accept work only for a specific group.
        // Do not accept work not associated with the specified group.
        await this._client.setAsync(`worker-${info.id}-group`, info.group);
      }
    } finally {
      await lock.unlock();
    }
  }

  /**
   * Removes the worker and frees its documents, returning how many were freed (possibly 0). Given
   * an incarnation, removes nothing and returns null if the worker is not registered as it.
   */
  public async removeWorker(workerId: string, incarnation?: string): Promise<number | null> {
    log.info(`DocWorkerMap.removeWorker ${workerId}${incarnation === undefined ? "" : ` ${incarnation}`}`);
    let assignments: string[] = [];
    let workerIncarnation = "";
    const lock = await this._redlock.lock("workers-lock", LOCK_TIMEOUT);
    try {
      const info = await this._client.hgetallAsync(`worker-${workerId}`);
      if (incarnation !== undefined && info?.incarnation !== incarnation) { return null; }
      workerIncarnation = info?.incarnation || "";
      assignments = await this._removeWorkerUnderLock(workerId);
    } finally {
      await lock.unlock();
    }

    let freed = 0;
    for (let i = 0; i < assignments.length; i += UNLINK_BATCH) {
      const keys = assignments.slice(i, i + UNLINK_BATCH).map(docId => `doc-${docId}`);
      freed += await this._client.evalAsync(
        FREE_SCRIPT, keys.length, ...keys, workerId, workerIncarnation);
    }
    return freed;
  }

  public async getRegisteredWorkerCount(): Promise<number> {
    // scard, not smembers: this is asked on behalf of an installation that is told how many
    // servers it runs and nothing further, so the ids are not fetched in the first place.
    return await this._client.scardAsync("workers");
  }

  public async getRegisteredWorkers(): Promise<DocWorkerRegistration[]> {
    // A stable order from one call to the next, with worker-2 ahead of worker-10.
    const byWorkerId = new Intl.Collator(undefined, { numeric: true });
    const workerIds = (await this._client.smembersAsync("workers")).sort(byWorkerId.compare);

    // Two passes, each one round trip, rather than a few round trips per worker. Availability
    // needs the group, which only the first pass knows, so it cannot be folded into one.
    const details = this._client.multi();
    for (const workerId of workerIds) {
      details.hgetall(`worker-${workerId}`);
      // Read rather than taken from the registration, this key being what availability is
      // keyed by below.
      details.get(`worker-${workerId}-group`);
      details.scard(`worker-${workerId}-docs`);
      details.exists(`worker-${workerId}-alive`);
    }
    // Replies come back flat, in the order queued, so they regroup into the four per worker.
    const results = await details.execAsync() ?? [];
    const perWorker = chunk(results.map(reply), 4) as
      [DocWorkerInfo | null, string | null, number | null, number | null][];

    const found = workerIds.flatMap((workerId, i) => {
      const [info, group, docCount, alive] = perWorker[i] ?? [];
      // A worker can deregister between the two reads, leaving an id with nothing behind it.
      return info ? [{ workerId, info, group, docCount, alive }] : [];
    });

    // The by-load set rather than `workers-available-${group}`. Membership means the same in both,
    // and this one carries the load as well, so availability and load come of a single read.
    const availability = this._client.multi();
    for (const w of found) {
      availability.zscore(`workers-available-by-load-${w.group || DEFAULT_GROUP}`, w.workerId);
    }
    const scores = (await availability.execAsync() ?? []).map(reply) as (string | null)[];

    return found.map((w, i) => {
      const score = scores[i];
      return {
        info: w.group ? { ...w.info, group: w.group } : w.info,
        // Absent from the set means unavailable, so there is no load to report either.
        available: score != null,
        load: score == null ? undefined : parseFloat(score),
        assignmentCount: w.docCount ?? 0,
        alive: Boolean(w.alive),
      };
    });
  }

  public async setWorkerAvailability(workerId: string, available: boolean): Promise<void> {
    log.info(`DocWorkerMap.setWorkerAvailability ${workerId} ${available}`);
    const group = await this._client.getAsync(`worker-${workerId}-group`) || DEFAULT_GROUP;
    if (available) {
      const docWorker = await this._client.hgetallAsync(`worker-${workerId}`) as DocWorkerInfo | null;
      if (!docWorker) { throw new Error("no doc worker contact info available"); }
      // TODO: remove `workers-available-${group}`.
      await this._client.saddAsync(`workers-available-${group}`, workerId);
      await this._client.zaddAsync(
        `workers-available-by-load-${group}`,
        0.0,
        workerId,
      );

      // If we're not assigned exclusively to a group, add this worker also to the general
      // pool of workers.
      if (!docWorker.group) {
        await this._client.saddAsync("workers-available", workerId);
      }
    } else {
      await this._client.sremAsync("workers-available", workerId);
      // TODO: remove `workers-available-${group}`.
      await this._client.sremAsync(`workers-available-${group}`, workerId);
      await this._client.zremAsync(`workers-available-by-load-${group}`, workerId);
    }
  }

  public async recordWorkerAlive(workerId: string): Promise<void> {
    await this._client.setexAsync(`worker-${workerId}-alive`, _aliveTtlSeconds(), "1");
  }

  public async isWorkerAlive(workerId: string): Promise<boolean> {
    return Boolean(await this._client.existsAsync(`worker-${workerId}-alive`));
  }

  /**
   * What a worker says about itself, in one round trip. Load does nothing where the worker is not
   * in the available set. Taken as the worker saying that it is running, as well.
   *
   * Note: This method should only be called by the worker.
   */
  public async setWorkerLoad(workerInfo: DocWorkerInfo, load: number): Promise<void> {
    log.rawDebug("DocWorkerMap.setWorkerLoad", {
      workerId: workerInfo.id,
      load,
    });
    const group = workerInfo.group || DEFAULT_GROUP;
    const op = this._client.multi();
    op.setex(`worker-${workerInfo.id}-alive`, _aliveTtlSeconds(), "1");
    // The "XX" argument means only update the key if it exists.
    op.zadd(`workers-available-by-load-${group}`, "XX", load, workerInfo.id);
    // A pipeline reports a failure in its replies, and one that did not run as nothing.
    const replies = await op.execAsync();
    if (!replies) { throw new Error("worker report was not applied"); }
    const failure = replies.find(result => result instanceof Error);
    if (failure) { throw failure; }
  }

  public async isWorkerRegistered(workerInfo: DocWorkerInfo): Promise<boolean> {
    const group = workerInfo.group || DEFAULT_GROUP;
    // TODO: replace with `workers-available-by-load-${group}`.
    return Boolean(await this._client.sismemberAsync(`workers-available-${group}`, workerInfo.id));
  }

  public async releaseAssignment(workerId: string, docId: string): Promise<void> {
    const op = this._client.multi();
    op.del(`doc-${docId}`);
    op.srem(`worker-${workerId}-docs`, docId);
    await op.execAsync();
  }

  public async getAssignments(workerId: string): Promise<string[]> {
    return this._client.smembersAsync(`worker-${workerId}-docs`);
  }

  /**
   * Defined by IDocWorkerMap.
   *
   * Looks up which DocWorker is responsible for this docId.
   * Responsibility could change at any time after this call, so it
   * should be treated as a hint, and clients should be prepared to be
   * refused and need to retry.
   */
  public async getDocWorker(docId: string): Promise<DocStatus | null> {
    const { doc } = await this._getDocAndChecksum(docId);
    return doc;
  }

  /**
   *
   * Defined by IDocWorkerMap.
   *
   * Assigns a DocWorker to this docId if one is not yet assigned.
   * Note that the assignment could be unmade at any time after this
   * call if the worker dies, is brought down, or for other potential
   * reasons in the future such as migration of individual documents
   * between workers.
   *
   * A preferred doc worker can be specified, which will be assigned
   * if no assignment is already made.
   *
   * For the special docId "import", return a potential assignment.
   * It will be up to the doc worker to assign the eventually
   * created document, if desired.
   *
   */
  public async assignDocWorker(docId: string, workerId?: string): Promise<DocStatus> {
    log.info(`DocWorkerMap.assignDocWorker ${docId} ${String(workerId)}`);
    if (docId === "import") {
      const lock = await this._redlock.lock(`workers-lock`, LOCK_TIMEOUT);
      try {
        const _workerId = await this._getAvailableWorkerId(DEFAULT_GROUP);
        if (!_workerId) { throw new Error("no doc worker available"); }
        const docWorker = await this._client.hgetallAsync(`worker-${_workerId}`) as DocWorkerInfo | null;
        if (!docWorker) { throw new Error("no doc worker contact info available"); }
        log.info(`DocWorkerMap.assignDocWorker ${docId} assigned to ${docWorker.id}`);
        return {
          docMD5: null,
          docWorker,
          isActive: false,
        };
      } finally {
        await lock.unlock();
      }
    }

    // Check if a DocWorker is already assigned; if so return result immediately
    // without locking.
    let docStatus = await this.getDocWorker(docId);
    if (docStatus) {
      log.info(`DocWorkerMap.assignDocWorker ${docId} already assigned to ${docStatus.docWorker.id}`);
      return docStatus;
    }

    if (workerId && !await this._client.sismemberAsync("workers-available", workerId)) {
      throw new Error(`worker ${workerId} not known or not available`);
    }

    // No assignment yet, so pick a worker and claim the document.
    for (let attempt = 0; attempt < ASSIGN_ATTEMPTS; attempt++) {
      let candidateId = workerId;
      if (!candidateId) {
        // Check if document has a preferred worker group set.
        const group = await this._client.getAsync(`doc-${docId}-group`) || DEFAULT_GROUP;

        // Let's start off by assigning documents to available workers.
        candidateId = await this._getAvailableWorkerId(group) || undefined;
        if (!candidateId) {
          // No workers available in the desired worker group.  Rather than refusing to
          // open the document, we fall back on assigning a worker from any of the workers
          // available, regardless of grouping.
          // This limits the impact of operational misconfiguration (bad redis setup,
          // or not starting enough workers).  It has the downside of potentially disguising
          // problems, so we log a warning.
          log.warn(`DocWorkerMap.assignDocWorker ${docId} found no workers for group ${group}`);
          candidateId = await this._client.srandmemberAsync("workers-available") || undefined;
        }
        if (!candidateId) { throw new Error("no doc workers available"); }
      }

      // Look up how to contact the worker.
      const docWorker = await this._client.hgetallAsync(`worker-${candidateId}`) as DocWorkerInfo | null;
      if (!docWorker) {
        if (workerId) { throw new Error("no doc worker contact info available"); }
        continue;
      }

      const [status, storedChecksum] = await this._client.evalAsync(CLAIM_SCRIPT, 4,
        `doc-${docId}`, `doc-${docId}-checksum`, `worker-${candidateId}-docs`, `worker-${candidateId}`,
        JSON.stringify(docWorker), docId, Math.ceil(CHECKSUM_TTL_MSEC / 1000.0)) as [number, string];
      const checksum = storedChecksum === "null" ? null : storedChecksum;

      if (status === 1) {
        log.info(`DocWorkerMap.assignDocWorker ${docId} assigned to ${docWorker.id}`);
        return { docMD5: checksum, docWorker, isActive: true };
      }

      if (status === -1) {
        if (workerId) { throw new Error(`worker ${workerId} not known or not available`); }
        continue;
      }

      // Another caller claimed it first: report what they chose.
      docStatus = await this.getDocWorker(docId);
      if (docStatus) {
        log.info(`DocWorkerMap.assignDocWorker ${docId} assigned concurrently to ${docStatus.docWorker.id}`);
        return docStatus;
      }
    }
    throw new Error(`could not assign a worker to ${docId}`);
  }

  /**
   *
   * Defined by IDocWorkerMap.
   *
   * Assigns a specific DocWorker to this docId if one is not yet assigned.
   *
   */
  public async getDocWorkerOrAssign(docId: string, workerId: string): Promise<DocStatus> {
    return this.assignDocWorker(docId, workerId);
  }

  public async updateDocStatus(docId: string, checksum: string): Promise<void> {
    return this.updateChecksum("doc", docId, checksum);
  }

  public async updateChecksum(family: string, key: string, checksum: string) {
    await this._client.setexAsync(`${family}-${key}-checksum`, CHECKSUM_TTL_MSEC / 1000.0, checksum);
  }

  public async getChecksum(family: string, key: string) {
    const checksum = await this._client.getAsync(`${family}-${key}-checksum`);
    return checksum === "null" ? null : checksum;
  }

  public getPermitStore(prefix: string, defaultTtlMs?: number): IPermitStore {
    const permitMsec = defaultTtlMs || (this._options?.permitMsec) || PERMIT_TTL_MSEC;
    const client = this._client;
    return {
      async setPermit(permit: Permit, ttlMs?: number): Promise<string> {
        const key = formatPermitKey(uuidv4(), prefix);
        // seems like only integer seconds are supported?
        const duration = ttlMs || permitMsec;
        await client.setexAsync(key, Math.ceil(duration / 1000.0), JSON.stringify(permit));
        return key;
      },
      async getPermit(key: string): Promise<Permit | null> {
        if (!checkPermitKey(key, prefix)) { throw new Error("permit could not be read"); }
        const result = await client.getAsync(key);
        return result && JSON.parse(result);
      },
      async removePermit(key: string): Promise<void> {
        if (!checkPermitKey(key, prefix)) { throw new Error("permit could not be read"); }
        await client.delAsync(key);
      },
      async close() {
        // nothing to do
      },
      getKeyPrefix() {
        return formatPermitKey("", prefix);
      },
    };
  }

  public async close(): Promise<void> {
    for (const cli of this._clients || []) {
      await cli.quitAsync();
    }
  }

  public async getElection(name: string, durationInMs: number): Promise<string | null> {
    // Could use "set nx" for election, but redis docs don't encourage that any more,
    // favoring redlock:
    //   https://redis.io/commands/setnx#design-pattern-locking-with-codesetnxcode
    const redisKey = `nomination-${name}`;
    const lock = await this._redlock.lock(`${redisKey}-lock`, LOCK_TIMEOUT);
    try {
      if (await this._client.getAsync(redisKey) !== null) { return null; }
      const electionKey = uuidv4();
      // seems like only integer seconds are supported?
      await this._client.setexAsync(redisKey, Math.ceil(durationInMs / 1000.0), electionKey);
      return electionKey;
    } finally {
      await lock.unlock();
    }
  }

  public async removeElection(name: string, electionKey: string): Promise<void> {
    const redisKey = `nomination-${name}`;
    const lock = await this._redlock.lock(`${redisKey}-lock`, LOCK_TIMEOUT);
    try {
      const current = await this._client.getAsync(redisKey);
      if (current === electionKey) {
        await this._client.delAsync(redisKey);
      } else if (current !== null) {
        throw new Error("could not remove election");
      }
    } finally {
      await lock.unlock();
    }
  }

  public async getWorkerGroup(workerId: string): Promise<string | null> {
    return this._client.getAsync(`worker-${workerId}-group`);
  }

  public async getDocGroup(docId: string): Promise<string | null> {
    return this._client.getAsync(`doc-${docId}-group`);
  }

  public async updateDocGroup(docId: string, docGroup: string): Promise<void> {
    await this._client.setAsync(`doc-${docId}-group`, docGroup);
  }

  public async removeDocGroup(docId: string): Promise<void> {
    await this._client.delAsync(`doc-${docId}-group`);
  }

  public getRedisClient(): RedisClient {
    return this._client;
  }

  /**
   * Fetch the doc-<docId> hash and doc-<docId>-checksum key from redis.
   * Return as a decoded DocStatus and a checksum.
   */
  private async _getDocAndChecksum(docId: string): Promise<{
    doc: DocStatus | null,
    checksum: string | null,
  }> {
    const [valid, checksumRaw, workerJson, isActive] = await this._client.evalAsync(
      GET_DOC_SCRIPT, 2, `doc-${docId}`, `doc-${docId}-checksum`) as [number, string, string, string];
    // Redis cannot store a null value, so we encode it as 'null', which does
    // not match any possible MD5.
    const checksum = (checksumRaw === "null" || checksumRaw === "") ? null : checksumRaw;
    if (valid !== 1) {
      return { doc: null, checksum };
    }
    // Fields are JSON encoded since redis cannot store them directly.
    const doc = {
      docWorker: JSON.parse(workerJson),
      isActive: isActive ? JSON.parse(isActive) : false,
      docMD5: checksum,
    } as DocStatus;
    return { doc, checksum };
  }

  /**
   * Returns the ID of an available worker or `null` if no workers are
   * available.
   *
   * If `GRIST_EXPERIMENTAL_WORKER_ASSIGNMENT` is set, selection will be
   * biased towards workers with lower load. Otherwise, selection will
   * be random.
   */
  private async _getAvailableWorkerId(group: string): Promise<string | null> {
    // TODO: Make weighted random selection the default and remove feature flag.
    if (isAffirmative(process.env.GRIST_EXPERIMENTAL_WORKER_ASSIGNMENT)) {
      return await this._getAvailableWorkerIdByLoad(group);
    } else {
      return await this._client.srandmemberAsync(`workers-available-${group}`);
    }
  }

  /**
   * Returns the ID of an available worker or `null` if no workers are
   * available.
   *
   * Workers are chosen using weighted random selection, where weights are
   * the complement of the load on a worker (`0.0` to `1.0` inclusive).
   */
  private async _getAvailableWorkerIdByLoad(group: string): Promise<string | null> {
    log.debug(`DocWorkerMap._getAvailableWorkerIdByLoad ${group}`);
    const script = `
      local workers = redis.call("ZRANGE", KEYS[1], 0, -1, "WITHSCORES")
      if #workers == 0 then
        return nil
      end

      -- Convert worker loads to weights
      local worker_weights = {}
      local worker_weights_sum = 0
      for i = 2, #workers, 2 do
        -- load is stored at even indexes (Lua tables start at index 1)
        local load = tonumber(workers[i])
        -- approximate weight by taking its complement
        local weight = 1 - load
        if weight < 0 then weight = 0 end
        table.insert(worker_weights, weight)
        worker_weights_sum = worker_weights_sum + weight
      end

      -- We pass in our own random number instead of using math.random(),
      -- which seems to always use the same seed in Redis
      local rand = tonumber(ARGV[1])

      -- If all weights are 0, pick a worker randomly
      if worker_weights_sum == 0 then
        local count = #workers / 2
        local idx = math.floor(rand * count) + 1
        return workers[(idx - 1) * 2 + 1]
      end

      -- Otherwise, use weighted random selection
      local target = rand * worker_weights_sum
      local sum = 0
      for i = 1, #workers, 2 do
        local weight = worker_weights[(i + 1) / 2]
        sum = sum + weight
        if target <= sum then
          return workers[i]
        end
      end

      return nil
    `;
    const keyCountAndValues = [1, `workers-available-by-load-${group}`];
    const args = [Math.random()];
    log.debug(`DocWorkerMap._getAvailableWorkerIdByLoad random value is ${args[0]}`);
    return await this._client.evalAsync(
      script,
      ...keyCountAndValues,
      ...args,
    );
  }

  /**
   * Removes the worker and frees its documents. The caller holds workers-lock.
   */
  private async _removeWorkerUnderLock(workerId: string): Promise<string[]> {
    // Drop out of available set first.
    await this._client.sremAsync("workers-available", workerId);
    const group = await this._client.getAsync(`worker-${workerId}-group`) || DEFAULT_GROUP;
    // TODO: remove `workers-available-${group}`.
    await this._client.sremAsync(`workers-available-${group}`, workerId);
    await this._client.zremAsync(`workers-available-by-load-${group}`, workerId);
    // At this point, this worker should no longer be receiving new doc assignments, though
    // clients may still be directed to the worker.

    await this._client.delAsync(`worker-${workerId}`);
    const assignments = await this._client.smembersAsync(`worker-${workerId}-docs`) || [];

    // Now remove worker-{workerId}* keys.
    await this._client.delAsync(`worker-${workerId}-docs`);
    await this._client.delAsync(`worker-${workerId}-group`);

    // Forget about this worker completely.
    await this._client.sremAsync("workers", workerId);
    await this._client.delAsync(`worker-${workerId}-alive`);
    return assignments;
  }
}

// If we don't have redis available and use a DummyDocWorker, it should be a singleton.
let dummyDocWorkerMap: DummyDocWorkerMap | null = null;

export function getDocWorkerMap(): IDocWorkerMap {
  if (process.env.REDIS_URL) {
    log.info("Creating Redis-based DocWorker");
    return new DocWorkerMap();
  } else {
    log.info("Creating local/dummy DocWorker");
    dummyDocWorkerMap = dummyDocWorkerMap || new DummyDocWorkerMap();
    return dummyDocWorkerMap;
  }
}
