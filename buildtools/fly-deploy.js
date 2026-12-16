const crypto = require("crypto");
const util = require("util");
const childProcess = require("child_process");
const fs = require("fs/promises");

const exec = util.promisify(childProcess.exec);

const org = "grist-labs";
const expirationSec = 30 * 24 * 60 * 60;  // 30 days

function getAppName(branchName = getBranchName()) {
  return sanitizeName(branchName, {
    prefix: "grist-",
    maxLength: 62,
    separator: "-",
    replacePattern: /[\W|_]+/g
  });
}

function getVolumeName() {
  return sanitizeName(getBranchName(), {
    prefix: "gv_",
    maxLength: 30,
    separator: "_",
    replacePattern: /\W+/g
  });
}

const getBranchName = () => {
  if (!process.env.BRANCH_NAME) { console.log("Usage: Need BRANCH_NAME env var"); process.exit(1); }
  return process.env.BRANCH_NAME;
};

async function main() {
  switch (process.argv[2]) {
    case "deploy": {
      const name = getAppName();
      const volName = getVolumeName();
      if (!await appExists(name)) {
        await appCreate(name);
        await volCreate(name, volName);
      } else {
        // Check if volume exists, and create it if not. This is needed because there was an API
        // change in flyctl (mandatory -y flag) and some apps were created without a volume.
        if (!(await volList(name)).length) {
          await volCreate(name, volName);
        }
      }
      await prepConfig(name, volName);
      await appDeploy(name);
      break;
    }
    case "destroy": {
      const name = getAppName();
      if (await appExists(name)) {
        await appDestroy(name);
      }
      break;
    }
    case "clean": {
      const staleApps = await findStaleApps();
      for (const appName of staleApps) {
        await appDestroy(appName);
      }
      break;
    }
    default: {
      console.log(`Usage:
  deploy:   create (if needed) and deploy fly app grist-{BRANCH_NAME}.
  destroy:  destroy fly app grist-{BRANCH_NAME}
  clean:    destroy all grist-* fly apps whose time has come
            (according to FLY_DEPLOY_EXPIRATION env var set at deploy time),
            and, with GITHUB_TOKEN set, this repo's apps whose pull request is
            closed or no longer has the 'preview' label

  DRYRUN=1 in environment will show what would be done
`);
      process.exit(1);
    }
  }
}

function getDockerTag(name) {
  return `registry.fly.io/${name}:latest`;
}

const appExists = (name) => runFetch(`flyctl status -a ${name}`).then(() => true).catch(() => false);
// We do not deploy at the create stage, since the Docker image isn't ready yet.
// Assigning --image prevents flyctl from making inferences based on the codebase and provisioning unnecessary postgres/redis instances.
const appCreate = (name) => runAction(`flyctl launch --no-deploy --auto-confirm --image ${getDockerTag(name)} --name ${name} -r ewr -o ${org}`);
const volCreate = (name, vol) => runAction(`flyctl volumes create ${vol} -s 1 -r ewr -y -a ${name}`);
const volList = (name) => runFetch(`flyctl volumes list -a ${name} -j`).then(({stdout}) => JSON.parse(stdout));
const appDeploy = async (name) => {
  try {
    await runAction("flyctl auth docker");
    await runAction(`docker image tag grist-core:preview ${getDockerTag(name)}`);
    await runAction(`docker push ${getDockerTag(name)}`);
    await runAction(`flyctl deploy --app ${name} --image ${getDockerTag(name)}`);
  } catch (e) {
    console.log(`Error occurred when deploying: ${e}`);
    process.exit(1);
  }
};

async function appDestroy(name) {
  await runAction(`flyctl apps destroy ${name} -y`);
}

async function prepConfig(name, volName) {
  const configPath = "./fly.toml";
  const configTemplatePath = "./buildtools/fly-template.toml";
  const envVarsPath = "./buildtools/fly-template.env";
  const template = await fs.readFile(configTemplatePath, {encoding: "utf8"});

  // Parse envVarsPath manually to avoid the need to install npm modules. It supports comments,
  // strips whitespace, and splits on "=". (If not for comments, we could've used json.)
  // The reason it's separate is to allow it to come from untrusted branches.
  const envVars = [];
  const envVarsContent = await fs.readFile(envVarsPath, {encoding: "utf8"});
  for (const line of envVarsContent.split(/\n/)) {
    const match = /^(?:\s*([^#=]+?)\s*=\s*([^#]*?))?\s*(?:#.*)?$/.exec(line);
    if (!match) {
      throw new Error(`Invalid syntax in ${envVarsPath}, in ${line}`);
    }
    // The regexp also matches empty lines, but if match[1] is present, then we have key=value.
    if (match[1]) {
      envVars.push(`  ${stringifyTomlString(match[1])} = ${stringifyTomlString(match[2])}`);
    }
  }

  // Calculate the time when we can destroy the app, used by findStaleApps.
  const expiration = new Date(Date.now() + expirationSec * 1000).toISOString();
  const config = template
    .replace(/{APP_NAME}/g, name)
    .replace(/{VOLUME_NAME}/g, volName)
    .replace(/{FLY_DEPLOY_EXPIRATION}/g, expiration)
    .replace(/{FLY_DEPLOY_REPO}/g, process.env.GITHUB_REPOSITORY || "")

    // If there are any process.env vars starting with "FLY_ENV__",
    // append them (without the prefix) at the point after the line
    // with the <FLY_ENV__> tag.
    .replace(/<FLY_ENV__>.*/, `$&\n${extraVars()}`)

    // If there are any env vars, append them after line with <fly-template.env> tag.
    .replace(/<fly-template.env>.*/, `$&\n${envVars.join("\n")}`);

  await fs.writeFile(configPath, config);
}

function extraVars() {
  const lines = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("FLY_ENV__")) {
      const varName = name.slice("FLY_ENV__".length);
      lines.push(`  ${stringifyTomlString(varName)} = ${stringifyTomlString(value)}`);
    }
  }
  return lines.join("\n");
}

// Stringify a string for safe inclusion into toml. (We are careful not to allow it to escape
// being a string.)
function stringifyTomlString(str) {
  // JSON.stringify() is sufficient to produce a safe TOML string.
  return JSON.stringify(String(str));
}

// We have strict limits on how long names can be, but we want them
// both human readable and reasonably unique, so make some trade-offs.
function sanitizeName(branchName, options) {
  const { prefix, maxLength, separator, replacePattern } = options;
  const sanitized = branchName.toLowerCase().replace(replacePattern, separator);
  const name = prefix + sanitized;

  if (name.length <= maxLength) {
    return name;
  }

  // Add a short hash to avoid colliding with similarly named branches.
  const hashLength = 6;
  const hash = crypto.createHash("sha256").update(branchName).digest("hex").substring(0, hashLength);
  const maxBranchLength = maxLength - prefix.length - hash.length - separator.length;

  // Take from the end of the branch name.
  const branchPart = sanitized.substring(sanitized.length - maxBranchLength);
  return prefix + branchPart + separator + hash;
}

function runFetch(cmd) {
  console.log(`Running: ${cmd}`);
  return exec(cmd);
}

async function runAction(cmd) {
  if (process.env.DRYRUN) {
    console.log(`Would run: ${cmd}`);
    return;
  }
  console.log(`Running: ${cmd}`);
  const cp = childProcess.spawn(cmd, {shell: true, stdio: "inherit"});
  return new Promise((resolve, reject) => {
    cp.on("error", reject);
    cp.on("exit", function (code) {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`exited with code ${code}`));
      }
    });
  });
}

// Names of apps that fly-deploy.yml deploys for open pull requests with the 'preview' label.
async function getPreviewAppNames() {
  const {GITHUB_REPOSITORY, GITHUB_TOKEN} = process.env;
  const names = new Set();
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/repos/${GITHUB_REPOSITORY}/pulls?state=open&base=main&per_page=100&page=${page}`;
    const resp = await fetch(url, {headers: {Authorization: `Bearer ${GITHUB_TOKEN}`}});
    if (!resp.ok) {
      throw new Error(`Listing pull requests failed: ${resp.status} ${await resp.text()}`);
    }
    const prs = await resp.json();
    for (const pr of prs) {
      if (pr.head.repo && pr.labels.some(label => label.name === "preview")) {
        names.add(getAppName(`${pr.head.repo.full_name}-${pr.head.ref}`));
      }
    }
    if (prs.length < 100) { break; }
  }
  return names;
}

async function findStaleApps() {
  const {stdout} = await runFetch(`flyctl apps list -j`);
  const list = JSON.parse(stdout);
  // Fetched after listing apps, so that an app deployed meanwhile has its pull request here.
  const repo = process.env.GITHUB_REPOSITORY;
  const previewAppNames = (repo && process.env.GITHUB_TOKEN) ? await getPreviewAppNames() : null;
  const appNames = [];
  for (const app of list) {
    if (app.Organization?.Slug !== org) {
      continue;
    }
    const {stdout} = await runFetch(`flyctl config display -a ${app.Name}`);
    const env = JSON.parse(stdout).env;
    const expiration = env?.FLY_DEPLOY_EXPIRATION;
    if (!expiration) {
      continue;
    }
    const expiresAt = Number(new Date(expiration));
    if (isNaN(expiresAt)) {
      console.warn(`Skipping ${app.Name} with invalid expiration ${expiration}`);
    } else if (Date.now() > expiresAt) {
      console.log(`Will clean ${app.Name}; expired at ${expiration}`);
      appNames.push(app.Name);
    } else if (previewAppNames && env.FLY_DEPLOY_REPO === repo && !previewAppNames.has(app.Name)) {
      console.log(`Will clean ${app.Name}; no open pull request with the 'preview' label`);
      appNames.push(app.Name);
    } else {
      console.log(`Skipping ${app.Name}; not reached expiration of ${expiration}`);
    }
  }
  return appNames;
}

main().catch(err => { console.warn("ERROR", err); process.exit(1); });
