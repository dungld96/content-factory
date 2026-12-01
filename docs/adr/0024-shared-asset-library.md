# ADR-0024: A shared asset library organised by folders

- Status: Accepted (owner, 2026-12-01; `docs/design/P6-design-review-package.md` revision 1)
- Date: 2026-12-01
- Milestone: post-MVP P6

## Context

Every asset belongs to a project (`assets.project_id NOT NULL`), and 20 relations reach assets
through composite keys `(project_id, asset_id)`. Uploaded photos, music and sound effects must be
uploaded again in each project. The owner wants one library that every project can draw from,
divided by folders, with every upload placed in a folder (default _Uncategorized_). Production
outputs carry lineage, job and cost links that rely on project scoping (rules 8–10, 13).

## Decision

1. Assets are of two kinds. Library assets have `project_id NULL` and exactly one folder; they are
   workspace-wide. Production assets keep `project_id` and their composite foreign keys; they never
   get a folder. A database `CHECK` keeps the kinds apart.
2. Folders are one level, workspace-wide, with a system folder _Uncategorized_.
3. Relations that may point at an upload (character/environment versions, scene references,
   generation inputs) use a simple foreign key plus a trigger that allows "a library asset or an
   asset of the same project".
4. A production output enters the library only as a copy (_Save to Library_) with recorded
   lineage; originals are never changed.
5. Every signed-in account has full rights on the library until permissions are redesigned.
6. Folders replace per-project collections, which are removed.

## Consequences

- Uploads are reusable across projects; production history, costs and isolation of outputs stay
  as they are.
- Project archive no longer affects uploaded assets.
- Reference validation has one shared rule in the domain and the database.
- Library access is not limited by project membership (accepted for a single-account workspace;
  revisit with the permissions redesign).

## Alternatives considered

- **Drop `project_id` from all assets.** Breaks the composite keys that tie outputs to their jobs,
  scenes and costs, and the lineage rules. Rejected.
- **A hidden "Library" project owning shared assets.** Keeps the schema but makes every reference
  cross-project and leaks a fake project into lists, budgets and permissions. Rejected.
- **Keep collections (many-to-many) and add a global scope.** The owner asked for folders where an
  asset has one place; collections stay more complex than needed. Rejected.
