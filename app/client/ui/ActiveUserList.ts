import { lockFocusUntilRemoved } from "app/client/lib/focusUtils";
import { makeT } from "app/client/lib/localization";
import { UserPresenceModel } from "app/client/models/UserPresenceModel";
import { createUserImage, cssUserImage } from "app/client/ui/UserImage";
import { clarifyingLabel, regionLabel } from "app/client/ui2018/a11yLabels";
import { cssHideForNarrowScreen } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { cssMenuElem, gristFloatingMenuClass } from "app/client/ui2018/menus";
import { VisibleUserProfile } from "app/common/ActiveDocAPI";
import { nativeCompare } from "app/common/gutil";
import { components, tokens } from "app/common/ThemePrefs";
import { getGristConfig } from "app/common/urlUtils";

import {
  Computed,
  dom,
  DomElementArg, IDisposableOwner,
  makeTestId,
  Observable,
  styled,
} from "grainjs";
import {
  defaultMenuOptions,
  IOpenController,
  setPopupToCreateDom,
} from "popweasel";

const t = makeT("ActiveUserList");
const testId = makeTestId("test-aul-");

export function buildActiveUserList(owner: IDisposableOwner, userPresenceModel: UserPresenceModel) {
  const totalUserIconSlots = 4;

  const visibleUserProfilesObs = Computed.create(owner, (use) => {
    const userProfiles = use(userPresenceModel.userProfiles);
    // Clamps max users between 0 and 99 to prevent display issues and errors
    const maxUsers = Math.min(Math.max(0, getGristConfig().userPresenceMaxUsers ?? 99), 99);
    return userProfiles
      .slice()
      .sort(compareUserProfiles)
      // Limits the display to avoid overly long lists on public documents.
      .slice(0, maxUsers);
  });

  const userMetadataObs = Computed.create(owner, (use) => {
    const visibleUsers = use(visibleUserProfilesObs);
    const totalUsers = visibleUsers.length;
    const totalVisibleUserIcons =
      totalUsers <= totalUserIconSlots ? totalUserIconSlots : totalUserIconSlots - 1;
    const totalHiddenUserIcons = totalUsers - totalVisibleUserIcons;
    return {
      totalVisibleUserIcons,
      totalHiddenUserIcons,
    };
  });

  const userIconProfilesObs = Computed.create(owner, (use) => {
    const totalIcons = use(userMetadataObs).totalVisibleUserIcons;
    const profiles = use(visibleUserProfilesObs).slice(0, totalIcons);
    // Reverses the order of user images, so that the z-index is automatically correct without explicitly setting it
    profiles.reverse();
    return profiles;
  });

  const showRemainingUsersIconObs = Computed.create(owner, (use) => {
    return totalUserIconSlots < use(visibleUserProfilesObs).length;
  });

  const isRemainingUsersMenuOpen = Observable.create(owner, false);

  const computedUserIcons = dom.forEach(userIconProfilesObs, (user) => {
    return dom("li", createUserIndicator(user, isRemainingUsersMenuOpen));
  });

  const remainingUsersIndicator = dom.maybe(showRemainingUsersIconObs, () => {
    return dom("li",
      createRemainingUsersIndicator(
        visibleUserProfilesObs,
        userMetadataObs,
        isRemainingUsersMenuOpen,
      ),
    );
  });

  return cssActiveUserList(
    cssHideForNarrowScreen.cls(""),
    remainingUsersIndicator,
    computedUserIcons,
    regionLabel(t("active user list")),
    testId("container"),
  );
}

function createUserIndicator(
  user: VisibleUserProfile,
  isRemainingUsersMenuOpen: Observable<boolean>,
) {
  return createUserListImage(
    user,
    dom.hide(isRemainingUsersMenuOpen),
    testId("user-icon"),
    { role: "button", tabindex: "0" }, // Make the image focusable so that the tooltip can be shown with keyboard.
    clarifyingLabel(user.name, {
      tooltipText: createTooltipContent(user),
      instantTooltip: true,
      forceAriaHiddenTooltip: true,
    }),
  );
}

function createRemainingUsersIndicator(
  usersObs: Observable<VisibleUserProfile[]>,
  metadataObs: Observable<UsersMetadata>,
  isRemainingUsersMenuOpen: Observable<boolean>,
) {
  return cssRemainingUsersButton(
    cssRemainingUsersImage(
      dom.domComputed((use) => {
        if (use(isRemainingUsersMenuOpen)) {
          return icon("CrossBig");
        } else {
          return `+${use(metadataObs).totalHiddenUserIcons}`;
        }
      }),
      cssUserImage.cls("-medium"),
      dom.style("font-size", "12px"),
    ),
    clarifyingLabel(t("open full active user list")),
    (elem) => {
      setPopupToCreateDom(elem, (ctl) => {
        isRemainingUsersMenuOpen.set(true);
        ctl.onDispose(() => isRemainingUsersMenuOpen.set(false));
        return buildRemainingUsersList(ctl, usersObs);
      }, defaultMenuOptions);
    },
    dom.attr("aria-expanded", use => use(isRemainingUsersMenuOpen) ? "true" : "false"),
    testId("all-users-button"),
  );
}

function buildRemainingUsersList(
  ctl: IOpenController,
  usersObs: Observable<VisibleUserProfile[]>,
) {
  return cssMenuElem(
    { role: "list" },
    dom.cls(gristFloatingMenuClass),
    lockFocusUntilRemoved(ctl),
    dom.onKeyDown({ Escape: () => ctl.close() }),
    dom.domComputed(usersObs, users => users.map(user =>
      cssRemainingUsersMenuItem(
        createUserImage(user, "medium", { "aria-hidden": "true" }),
        dom("div", createUsername(user.name), createEmail(user.email)),
        testId("user-list-user"),
      ),
    )),
  );
}

const createTooltipContent = (user: VisibleUserProfile) => {
  return [createUsername(user.name), createEmail(user.email)];
};

function createUsername(name: string) {
  return cssUsername(dom("span", testId("user-name"), name));
}

function createEmail(email?: string) {
  if (!email) {
    return null;
  }
  return cssEmail(dom("span", testId("user-email"), email));
}

const cssUsername = styled("div", `
  font-weight: ${tokens.headerControlTextWeight};
`);

const cssEmail = styled("div", `
  font-size: ${tokens.smallFontSize};
`);

// Flex-direction is reversed to give us the correct overlaps without messing with z-indexes.
const cssActiveUserList = styled("ul", `
  display: flex;
  align-items: center;
  justify-content: end;
  list-style: none;

  margin: 0;
  padding: 0;
  border: 0 solid;

  flex-direction: row-reverse;

  & > * {
    margin-left: -4px
  }

  & > :last-child {
    margin-left: 0px;
  }
`);

const userImageBorderCss = `
  border: 2px solid ${components.topHeaderBg};
  box-sizing: content-box;
`;

const createStyledUserImage = styled(createUserImage, `
  ${userImageBorderCss};
`);

const createUserListImage = (user: Parameters<typeof createUserImage>[0], ...args: DomElementArg[]) =>
  createStyledUserImage(
    user,
    "medium",
    cssUserImage.cls("-reduced"),
    ...args,
  );

const cssRemainingUsersImage = styled(cssUserImage, `
  margin-left: -4px;
  background-color: ${tokens.secondary};
  ${userImageBorderCss};
  --icon-color: ${tokens.white};

  &:hover {
    background-color: ${tokens.secondaryMuted};
  }
`);

const cssRemainingUsersButton = styled("button", `
  margin: 0;
  padding: 0;
  border: 0 solid;
  font: inherit;
  letter-spacing: inherit;
  color: inherit;
  border-radius: 0;
  background-color: transparent;
  opacity: 1;
  appearance: button;
`);

export const cssRemainingUsersMenuItem = styled("li", `
  display: flex;
  justify-content: flex-start;
  padding: var(--weaseljs-menu-item-padding, 8px 24px);
  align-items: center;
  color: ${components.menuItemFg};
  --icon-color: ${components.accentIcon};
  text-transform: none;

  & > :first-child {
    margin-right: 5px;
  }
`);

function compareUserProfiles(a: VisibleUserProfile, b: VisibleUserProfile) {
  return nativeCompare(a.isAnonymous, b.isAnonymous) || nativeCompare(a.name, b.name);
}

interface UsersMetadata {
  totalVisibleUserIcons: number;
  totalHiddenUserIcons: number;
}
