import { makeT } from "app/client/lib/localization";
import { reportError } from "app/client/models/errors";
import { OrgConfigsAPI } from "app/client/ui/ConfigsAPI";
import { theme, vars } from "app/client/ui2018/cssVars";
import { toggleSwitch } from "app/client/ui2018/toggleSwitch";
import { AiAssistantConfig } from "app/common/Config";
import { isOwner } from "app/common/roles";
import { getGristConfig } from "app/common/urlUtils";
import { Organization } from "app/common/UserAPI";

import { Computed, dom, DomContents, IDisposableOwner, makeTestId, Observable, styled } from "grainjs";

const t = makeT("AiAssistantSettings");

const testId = makeTestId("test-ai-assistant-settings-");

/**
 * Creates an observable of a site's assistant settings, which stores changes when set.
 * Writes are optimistic - the observable changes immediately, and a failed write restores the
 * previous value and reports the error.
 *
 * Be aware this mutates the org object to keep it up to date.
 */
export function createAiAssistantConfigObs(
  owner: IDisposableOwner, org: Organization,
): Observable<AiAssistantConfig> {
  const store = Observable.create(owner, org.aiAssistant ?? {});
  return Computed.create(owner, use => use(store)).onWrite((config) => {
    const previous = store.get();
    store.set(config);
    org.aiAssistant = config;
    new OrgConfigsAPI(org.id).updateConfig("ai_assistant", config)
      .catch((err) => {
        store.set(previous);
        org.aiAssistant = previous;
        reportError(err);
      });
  });
}

/**
 * Builds the site's assistant control on its own, for pages that bring their own card and
 * heading.
 */
export function buildAiAssistantSettingsControl(
  owner: IDisposableOwner,
  aiConfig: Observable<AiAssistantConfig>,
): DomContents {
  const toggleEnabled = Computed.create(owner, aiConfig, (use, config) => !config.disabled)
    .onWrite(value => aiConfig.set({ ...aiConfig.get(), disabled: !value }));
  return cssControl(
    toggleSwitch(toggleEnabled, {
      label: t("Enable the AI Assistant on this site"),
      args: [testId("toggle")],
    }),
    cssHint(t("When off, nobody on this site can use the AI Assistant.")),
    testId("control"),
  );
}

/**
 * Builds the site's assistant settings under a heading supplied by the host page, so that the
 * section sits in that page's own idiom. Renders nothing when there is nothing for the viewer to
 * configure.
 */
export function buildAiAssistantSettingsSection(
  owner: IDisposableOwner,
  org: Organization | null,
  aiConfig: Observable<AiAssistantConfig> | null,
  buildHeading: (label: string) => DomContents,
): DomContents {
  // A personal site's copy of this control is on the account page, so that one setting has one
  // place to change it.
  if (!org || org.owner || !canConfigureAiAssistant(org) || !aiConfig) {
    return null;
  }

  return dom("div",
    buildHeading(t("AI Assistant")),
    buildAiAssistantSettingsControl(owner, aiConfig),
    testId("section"),
  );
}

/**
 * Checks whether the site's assistant settings should be offered to the viewer. Keyed on what
 * the install configured rather than on the site's own choice, so that an owner of a site that
 * has turned the assistant off can still reach the control.
 */
function canConfigureAiAssistant(org: Organization): boolean {
  return Boolean(getGristConfig().assistant) && isOwner(org);
}

const cssControl = styled("div", `
  display: flex;
  flex-direction: column;
  gap: 6px;
`);

const cssHint = styled("div", `
  font-size: ${vars.mediumFontSize};
  color: ${theme.lightText};
`);
