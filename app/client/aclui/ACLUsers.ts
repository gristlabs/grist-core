import { makeT } from "app/client/lib/localization";
import { DocPageModel } from "app/client/models/DocPageModel";
import { urlState } from "app/client/models/gristUrlState";
import { dropdownWithSearch, IDropdownGroup } from "app/client/ui/searchDropdown";
import { createUserImage } from "app/client/ui/UserImage";
import { cssMemberImage, cssMemberListItem, cssMemberPrimary,
  cssMemberSecondary, cssMemberText } from "app/client/ui/UserItem";
import { testId } from "app/client/ui2018/cssVars";
import { PermissionDataWithExtraUsers } from "app/common/ActiveDocAPI";
import { IGristUrlState, userOverrideParams } from "app/common/gristUrls";
import { waitGrainObs } from "app/common/gutil";
import { FullUser } from "app/common/LoginSessionAPI";
import { ANONYMOUS_USER_EMAIL, EVERYONE_EMAIL } from "app/common/UserAPI";
import { compareUsersForDisplay, getRealAccess, UserAccessData } from "app/common/UserAPI";
import { getUserRoleText } from "app/common/UserAPI";

import { Computed, Disposable, dom, DomContents, Observable, styled } from "grainjs";
import noop from "lodash/noop";
import { IMenuOptions, IPopupOptions } from "popweasel";

const t = makeT("ACLUsers");
const userT = makeT("UserManagerModel");

function isSpecialEmail(email: string) {
  return email === ANONYMOUS_USER_EMAIL || email === EVERYONE_EMAIL;
}

export class ACLUsersPopup extends Disposable {
  public readonly isInitialized = Observable.create(this, false);
  public readonly allUsers = Observable.create<UserAccessData[]>(this, []);
  private _shareUsers: UserAccessData[] = [];           // Users doc is shared with.
  private _attributeTableUsers: UserAccessData[] = [];  // Users mentioned in attribute tables.
  private _exampleUsers: UserAccessData[] = [];         // Example users.
  private _currentUser: FullUser | null = null;
  private _viewAsMenuOptions = Computed.create(this, use => use(this.allUsers).map(user => ({
    label: `${user.name || user.email} (${getUserRoleText(user)})`,
    value: user,
  })));

  constructor(public pageModel: DocPageModel,
    private _fetch: () => Promise<PermissionDataWithExtraUsers | null> = () => this._fetchData()) {
    super();
  }

  public async load() {
    const permissionData = await this._fetch();
    if (this.isDisposed()) { return; }
    this.init(permissionData);
  }

  public getUsers() {
    const users = [...this._shareUsers, ...this._attributeTableUsers];
    if (this._showExampleUsers()) { users.push(...this._exampleUsers); }
    return users;
  }

  public init(permissionData: PermissionDataWithExtraUsers | null) {
    const pageModel = this.pageModel;
    this._currentUser = pageModel.userOverride.get()?.user || pageModel.appModel.currentValidUser;

    if (permissionData) {
      this._shareUsers = permissionData.users.map(user => ({
        ...user,
        access: getRealAccess(user, permissionData),
      }))
        .filter(user => user.access && !isSpecialEmail(user.email))
        .filter(user => this._currentUser?.id !== user.id)
        .sort(compareUsersForDisplay);
      this._attributeTableUsers = [...permissionData.attributeTableUsers].sort(compareUsersForDisplay);
      // Example users are kept in their original order (owner, editor, viewer).
      this._exampleUsers = permissionData.exampleUsers;
      this.allUsers.set(this.getUsers());
      this.isInitialized.set(true);
    }
  }

  // Optionally have document page reverts to the default page upon activation of the view as mode
  // by setting `options.resetDocPage` to true.
  public attachPopup(elem: HTMLElement, options: IMenuOptions & { resetDocPage?: boolean }) {
    const { resetDocPage, ...menuOptions } = options;
    const extraState: IGristUrlState = resetDocPage ? { docPage: undefined } : {};
    dropdownWithSearch<UserAccessData>({
      options: () => this._viewAsPopupGroups(),
      action: user => this._viewAsFromDropdown(user, extraState),
      placeholder: t("Search users"),
      ariaLabelInput: t("Search users"),
      ariaLabelList: t("View as"),
      popupOptions: menuOptions as IPopupOptions,
      menuClass: cssUsers.className,
      renderItem: item => this._renderViewAsPopupItem(item.value, extraState),
    })(elem);
  }

  // See 'attachPopup' for more info on the 'resetDocPage' option.
  public menu(options: IMenuOptions) {
    return dropdownWithSearch<UserAccessData>({
      options: this._viewAsMenuOptions,
      action: user => this._viewAsFromDropdown(user),
      onOpen: () => { this.load().catch(noop); },
      placeholder: t("Search users"),
      ariaLabelInput: t("Search users"),
      heading: t("View as"),
      popupOptions: options,
      renderItem: (item, content) => this._renderViewAsMenuItem(item.value, content),
    });
  }

  private async _fetchData() {
    const doc = this.pageModel.currentDoc.get();
    const gristDoc = await waitGrainObs(this.pageModel.gristDoc);
    return doc && gristDoc.docComm.getUsersForViewAs();
  }

  private _showExampleUsers() {
    return this._shareUsers.length + this._attributeTableUsers.length < 5;
  }

  private _viewAsPopupGroups(): IDropdownGroup<UserAccessData>[] {
    const toOption = (user: UserAccessData) => ({
      label: [user.name, user.email, userT(getUserRoleText(user))].filter(Boolean).join(" "),
      value: user,
    });
    const groups: IDropdownGroup<UserAccessData>[] = [];
    if (this._shareUsers.length > 0) {
      groups.push({ heading: t("Shared users"), options: this._shareUsers.map(toOption) });
    }
    if (this._attributeTableUsers.length > 0) {
      groups.push({
        heading: t("Other users from table"),
        options: this._attributeTableUsers.map(toOption),
      });
    }
    // Include example users only if there are not many "real" users.
    // It might be better to have an expandable section with these users, collapsed
    // by default, but that's beyond my UI ken.
    if (this._showExampleUsers() && this._exampleUsers.length > 0) {
      groups.push({ heading: t("Example Users"), options: this._exampleUsers.map(toOption) });
    }
    return groups;
  }

  private _renderViewAsPopupItem(user: UserAccessData, extraState: IGristUrlState) {
    const isExampleUser = !this._shareUsers.includes(user);
    // Match the pre-migration menu rows: apply cssUserItem without cssMemberListItem's min-height.
    const content = [
      cssUserItem.cls(""),
      cssMemberImage(
        createUserImage(isExampleUser ? "exampleUser" : user, "large"),
      ),
      cssMemberText(
        cssMemberPrimary(user.name || dom("span", user.email),
          cssRole("(", userT(getUserRoleText(user)), ")", testId("acl-user-access")),
        ),
        user.name ? cssMemberSecondary(user.email) : null,
      ),
      testId("acl-user-item"),
    ];
    // Keep each entry a real link when possible, so it can be opened in a new tab.
    if (this._needsForkToViewAs()) {
      return cssViewAsPopupItem(content);
    }
    return cssViewAsPopupItemLink(
      content,
      urlState().setHref(userOverrideParams(user.email, extraState)),
    );
  }

  private _renderViewAsMenuItem(user: UserAccessData, content: DomContents) {
    // Keep each entry a real link when possible, so it can be opened in a new tab.
    if (this._needsForkToViewAs()) {
      return [content, testId("acl-user-access"), testId("sd-searchable-list-item")];
    }
    return cssViewAsMenuItemLink(
      content,
      urlState().setHref(userOverrideParams(user.email)),
      testId("acl-user-access"),
      testId("sd-searchable-list-item"),
    );
  }

  private _needsForkToViewAs() {
    return Boolean(this.pageModel?.isPrefork.get() &&
      this.pageModel?.currentDoc.get()?.access !== "owners");
  }

  private async _viewAsFromDropdown(user: UserAccessData, extraState: IGristUrlState = {}) {
    if (this._needsForkToViewAs()) {
      const forkResult = await this.pageModel?.gristDoc.get()?.docComm.fork();
      if (!forkResult) { throw new Error("Failed to create fork"); }
      window.location.assign(urlState().makeUrl(userOverrideParams(user.email,
        { ...extraState, doc: forkResult.urlId })));
    } else {
      window.location.assign(urlState().makeUrl(userOverrideParams(user.email, extraState)));
    }
  }
}

const cssUsers = styled("div", `
  max-width: unset;
`);

const cssUserItem = styled(cssMemberListItem, `
  display: flex;
  width: auto;
  padding: 8px 16px;
  align-items: center;
`);

const cssRole = styled("span", `
  margin: 0 8px;
  font-weight: normal;
`);

// Cover the menu item padding so the whole row behaves like a link.
const cssViewAsMenuItemLink = styled("a", `
  display: block;
  margin: -8px -24px;
  padding: 8px 24px;
  color: inherit;
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
`);

const cssViewAsPopupItem = styled("div", `
  display: flex;
`);

const cssViewAsPopupItemLink = styled("a", `
  display: flex;
  margin: -8px -24px;
  color: inherit;
  text-decoration: none;
`);
