import {
  clarifyingLabel,
  iconLabel,
  inputLabel,
  regionLabel,
} from "app/client/ui2018/a11yLabels";
import { testId } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { initGristStyles } from "test/fixtures/projects/helpers/gristStyles";
import { withLocale } from "test/fixtures/projects/helpers/withLocale";

import { dom, DomElementArg, DomElementMethod, styled } from "grainjs";

type HostKind = "button" | "div" | "dialog" | "input";

const TIP_OPTS = { instantTooltip: true } as const;

interface Mount {
  cell: HTMLElement;
  labelName: string;
  hostKind: HostKind;
  label: DomElementMethod;
}

function setupTest() {
  const mounts: Mount[] = [];
  const page = cssPage(
    cssSection(
      cssHeading("iconLabel"),
      cell(mounts, "icon", "button", iconLabel("Search", TIP_OPTS)),
      cell(mounts, "icon", "div", iconLabel("Search", TIP_OPTS)),
      cell(mounts, "icon", "dialog", iconLabel("Search", TIP_OPTS)),
      cell(mounts, "icon", "input", iconLabel("Search", TIP_OPTS)),
    ),
    cssSection(
      cssHeading("regionLabel"),
      cell(mounts, "region", "button", regionLabel("Settings")!),
      cell(mounts, "region", "div", regionLabel("Settings")!),
      cell(mounts, "region", "dialog", regionLabel("Settings")!),
      cell(mounts, "region", "input", regionLabel("Settings")!),
    ),
    cssSection(
      cssHeading("inputLabel"),
      cell(mounts, "input", "button", inputLabel("Name", TIP_OPTS)),
      cell(mounts, "input", "div", inputLabel("Name", TIP_OPTS)),
      cell(mounts, "input", "dialog", inputLabel("Name", TIP_OPTS)),
      cell(mounts, "input", "input", inputLabel("Name", TIP_OPTS)),
    ),
    cssSection(
      cssHeading("clarifyingLabel"),
      cell(mounts, "clarifying", "button", clarifyingLabel("Allow Read", TIP_OPTS)),
      cell(mounts, "clarifying", "div", clarifyingLabel("Allow Read", TIP_OPTS)),
      cell(mounts, "clarifying", "dialog", clarifyingLabel("Allow Read", TIP_OPTS)),
      cell(mounts, "clarifying", "input", clarifyingLabel("Allow Read", TIP_OPTS)),
    ),
    cssSection(
      cssHeading("showTooltip: false"),
      cell(mounts, "icon-notip", "button", iconLabel("Quiet icon", { showTooltip: false })),
    ),
    // Parking spot so mouse can leave triggers without hovering another labeled host.
    cssPark("park", testId("park")),
  );
  return { page, mounts };
}

function cell(
  mounts: Mount[],
  labelName: string,
  hostKind: HostKind,
  label: DomElementMethod,
) {
  const id = `${labelName}-${hostKind}`;
  return cssCell(
    cssCellTitle(`${labelName} on <${hostKind}>`),
    testId(id),
    (cell) => { mounts.push({ cell, labelName, hostKind, label }); },
  );
}

function applyLabels(mounts: Mount[]) {
  for (const { cell, labelName, hostKind, label } of mounts) {
    const id = `${labelName}-${hostKind}`;
    const host = createHost(hostKind, testId(`${id}-host`));
    cell.appendChild(host);
    try {
      label(host);
    } catch (err) {
      cell.appendChild(dom("div", testId(`${id}-error`), (err as Error).message));
    }
  }
}

function createHost(kind: HostKind, ...args: DomElementArg[]): HTMLElement {
  switch (kind) {
    case "button":
      return dom("button", icon("Search"), ...args);
    case "div":
      return dom("div", "div content", ...args);
    case "dialog":
      return dom("dialog", { open: true }, "dialog content", ...args);
    case "input":
      return dom("input", { type: "text" }, ...args);
  }
}

const cssPage = styled("div", `
  display: flex;
  flex-direction: column;
  gap: 24px;
  margin: 24px;
  font-family: sans-serif;
`);

const cssSection = styled("section", `
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: flex-start;
`);

const cssHeading = styled("h2", `
  flex: 0 0 100%;
  margin: 0;
  font-size: 16px;
`);

const cssCell = styled("div", `
  border: 1px solid #ccc;
  border-radius: 4px;
  padding: 8px;
  min-width: 160px;
`);

const cssCellTitle = styled("div", `
  font-size: 12px;
  color: #666;
  margin-bottom: 6px;
`);

const cssPark = styled("div", `
  width: 40px;
  height: 40px;
`);

initGristStyles();
void withLocale(() => {
  const { page, mounts } = setupTest();
  dom.update(document.body, page);
  applyLabels(mounts);
});
