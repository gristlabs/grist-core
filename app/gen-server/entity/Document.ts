import { ApiError } from "app/common/ApiError";
import { DocumentUsage } from "app/common/DocUsage";
import { Role } from "app/common/roles";
import { DocReadOnlyReason, DocumentOptions, DocumentProperties, documentPropertyKeys, DocumentType,
  NEW_DOCUMENT_CODE } from "app/common/UserAPI";
import { AclRuleDoc } from "app/gen-server/entity/AclRule";
import { Alias } from "app/gen-server/entity/Alias";
import { Resource } from "app/gen-server/entity/Resource";
import { Secret } from "app/gen-server/entity/Secret";
import { User } from "app/gen-server/entity/User";
import { Workspace } from "app/gen-server/entity/Workspace";
import { nativeValues } from "app/gen-server/lib/values";

import { Column, Entity, JoinColumn, ManyToOne, OneToMany, PrimaryColumn } from "typeorm";

// Acceptable ids for use in document urls.
const urlIdRegex = /^[-a-z0-9]+$/i;

export function isValidUrlId(urlId: string) {
  if (urlId === NEW_DOCUMENT_CODE) { return false; }
  return urlIdRegex.exec(urlId);
}

@Entity({ name: "docs" })
export class Document extends Resource {
  @PrimaryColumn({ type: String })
  public id: string;

  @ManyToOne(type => Workspace)
  @JoinColumn({ name: "workspace_id" })
  public workspace: Workspace;

  @OneToMany(type => AclRuleDoc, aclRule => aclRule.document)
  public aclRules: AclRuleDoc[];

  // Indicates whether the doc is pinned to the org it lives in.
  @Column({ name: "is_pinned", type: Boolean, default: false })
  public isPinned: boolean;

  // Property that may be returned when the doc is fetched to indicate the access the
  // fetching user has on the doc, i.e. 'owners', 'editors', 'viewers'
  public access: Role | null;

  // Property set when the fetching user relies on sharing with the public (everyone@ or
  // anon@) for the access above: in their own right they would have less or none.
  public accessIsPublic?: boolean;

  // Property that may be returned when the doc is fetched to indicate the share it
  // is being accessed with. The identifier used is the linkId, which is the share
  // identifier that is the same between the home database and the document.
  // The linkId is not a secret, and need only be unique within a document.
  public linkId?: string | null;

  // Property set for forks, containing access the fetching user has on the trunk.
  public trunkAccess?: Role | null;

  // Property set when edits are refused, whatever the access above allows.
  public readOnlyReason?: DocReadOnlyReason;

  // a computed column with permissions.
  // {insert: false} makes sure typeorm doesn't try to put values into such
  // a column when creating documents.
  @Column({ name: "permissions", type: "text", select: false, insert: false, update: false })
  public permissions?: any;

  // a computed column with the permissions the fetching user has without any help from
  // sharing with the public. Only computed when looking up a single document.
  @Column({ name: "own_permissions", type: "text", select: false, insert: false, update: false })
  public ownPermissions?: any;

  @Column({ name: "url_id", type: "text", nullable: true })
  public urlId: string | null;

  @Column({ name: "removed_at", type: nativeValues.dateTimeType, nullable: true })
  public removedAt: Date | null;

  @Column({ name: "disabled_at", type: nativeValues.dateTimeType, nullable: true })
  public disabledAt: Date | null;

  @Column({ name: "grace_period_start", type: nativeValues.dateTimeType, nullable: true })
  public gracePeriodStart: Date | null;

  @OneToMany(type => Alias, alias => alias.doc)
  public aliases: Alias[];

  @Column({ name: "options", type: nativeValues.jsonEntityType, nullable: true })
  public options: DocumentOptions | null;

  @OneToMany(_type => Secret, secret => secret.doc)
  public secrets: Secret[];

  @Column({ name: "usage", type: nativeValues.jsonEntityType, nullable: true })
  public usage: DocumentUsage | null;

  @Column({ name: "created_by", type: "integer", nullable: true })
  public createdBy: number | null;

  @ManyToOne(_type => User)
  @JoinColumn({ name: "created_by" })
  public creator: User;

  @Column({ name: "trunk_id", type: "text", nullable: true })
  public trunkId: string | null;

  @ManyToOne(_type => Document, document => document.forks)
  @JoinColumn({ name: "trunk_id" })
  public trunk: Document | null;

  @OneToMany(_type => Document, document => document.trunk)
  public forks: Document[];

  @Column({ name: "type", type: "text", nullable: true })
  public type: DocumentType | null;

  public checkProperties(props: any): props is Partial<DocumentProperties> {
    return super.checkProperties(props, documentPropertyKeys);
  }

  // Note that `removedAt` and `disabledAt` are currently set by
  // HomeDBManager because their modification requires checks and
  // modifications on other entities such as user limits or guests of
  // associated workspace or org.
  //
  // These two properties are ignored by this method.
  public updateFromProperties(props: Partial<DocumentProperties>) {
    super.updateFromProperties(props);
    if (props.isPinned !== undefined) { this.isPinned = props.isPinned; }
    if (props.urlId !== undefined) {
      if (props.urlId !== null && !isValidUrlId(props.urlId)) {
        throw new ApiError("invalid urlId", 400);
      }
      this.urlId = props.urlId;
    }
    if (props.type !== undefined) { this.type = props.type; }
    if (props.options !== undefined) {
      // Options are merged over the existing state - unless options
      // object is set to "null", in which case the state is wiped
      // completely.
      if (props.options === null) {
        this.options = null;
      } else {
        this.options = this.options || {};
        if (props.options.description !== undefined) {
          this.options.description = props.options.description;
        }
        if (props.options.openMode !== undefined) {
          this.options.openMode = props.options.openMode;
        }
        if (props.options.icon !== undefined) {
          this.options.icon = sanitizeIcon(props.options.icon);
        }
        if (props.options.externalId !== undefined) {
          this.options.externalId = props.options.externalId;
        }
        if (props.options.tutorial !== undefined) {
          // Tutorial metadata is merged over the existing state - unless
          // metadata is set to "null", in which case the state is wiped
          // completely.
          if (props.options.tutorial === null) {
            this.options.tutorial = null;
          } else {
            this.options.tutorial = this.options.tutorial || {};
            if (props.options.tutorial.lastSlideIndex !== undefined) {
              this.options.tutorial.lastSlideIndex = props.options.tutorial.lastSlideIndex;
            }
            if (props.options.tutorial.percentComplete !== undefined) {
              this.options.tutorial.percentComplete = props.options.tutorial.percentComplete;
            }
          }
        }
        if (props.options.appearance !== undefined) {
          if (props.options.appearance === null) {
            this.options.appearance = null;
          } else {
            this.options.appearance = this.options.appearance || {};
            if (props.options.appearance.icon !== undefined) {
              this.options.appearance.icon = props.options.appearance.icon;
            }
          }
        }
        if (props.options.proposedChanges !== undefined) {
          if (props.options.proposedChanges === null) {
            this.options.proposedChanges = null;
          } else {
            this.options.proposedChanges = this.options.proposedChanges || {};
            // Merge individual properties, once there are more than one, following
            // the example of appearance and tutorial above.
            // TODO: add a helper? Seems a common pattern now.
            if (props.options.proposedChanges.mayHaveProposals !== undefined) {
              this.options.proposedChanges.mayHaveProposals = props.options.proposedChanges.mayHaveProposals;
            }
            if (props.options.proposedChanges.acceptProposals !== undefined) {
              this.options.proposedChanges.acceptProposals = props.options.proposedChanges.acceptProposals;
            }
          }
        }
        if (props.options.allowIndex !== undefined) {
          this.options.allowIndex = props.options.allowIndex;
        }
        // Normalize so that null equates with absence.
        for (const key of Object.keys(this.options) as (keyof DocumentOptions)[]) {
          if (this.options[key] === null) {
            delete this.options[key];
          }
        }
        // Normalize so that no options set equates with absense.
        if (Object.keys(this.options).length === 0) {
          this.options = null;
        }
      }
    }
  }
}

/**
 * In a query optimization, we filter docs in a CTE. There's no
 * direct way to tell TypeORM that this filtered version of docs
 * has the same structure as the table. So we create a entity
 * with a distinct name for this purpose. Does not exist in the
 * database.
 */
@Entity({ name: "filtered_docs" })
export class FilteredDocument extends Document {
}

// Check that icon points to an expected location.  This will definitely
// need changing, it is just a placeholder as the icon feature is developed.
function sanitizeIcon(icon: string | null) {
  if (icon === null) { return icon; }
  const url = new URL(icon);
  if (url.protocol !== "https:" || url.host !== "grist-static.com" || !url.pathname.startsWith("/icons/")) {
    throw new ApiError("invalid document icon", 400);
  }
  return url.href;
}
