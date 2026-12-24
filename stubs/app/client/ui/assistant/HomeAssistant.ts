import { AppModel } from "app/client/models/AppModel";
import { HomeModel } from "app/client/models/HomeModel";

import { DomContents, IDisposableOwner } from "grainjs";

export function hasHomeAssistantComposer(_appModel: AppModel): boolean {
  return false;
}

export function buildHomeAssistantComposer(
  _owner: IDisposableOwner,
  _opts: { homeModel: HomeModel; showIntro: boolean },
): DomContents {
  return null;
}
