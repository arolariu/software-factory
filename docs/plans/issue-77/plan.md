# Require before and after screenshots for frontend work

## Problem

Software Factory currently generates a well-structured work item, but its
drafting prompt does not require visual evidence for frontend work. The
factory's run prompts also do not tell implementers to capture and attach
before-and-after images, and there is no validator that recognizes the required
section or counts screenshots before a work item is used or a pull request is
made ready.

The requirement has two distinct moments. A new frontend work item cannot show
the implemented result yet, so it needs two explicit, labeled capture
placeholders or instructions. Completion requires those placeholders to have
become real, captioned screenshots: one of the absence or previous state and
one of the new behavior. The same rule must be re-evaluated when labels or
evidence change; a one-time check during work-item generation is not enough.

## Goals

- Centralize frontend-related classification and visual-evidence parsing in
  one pure policy, including the labels `frontend`, `ui`, `ux`, and
  `accessibility` and an explicit signal that a change affects UI/UX behavior.
- Generate `## Before and after` automatically for frontend-related drafts.
- Keep both generated and hand-written frontend work items usable while work is
  pending by requiring two labeled Markdown or HTML image placeholders.
- Require real before and after image references before a frontend pull request
  is accepted as ready.
- Return an actionable validation error that distinguishes a missing section,
  too few screenshots, unlabeled images, and missing captions or alt text.
- Re-read labels and pull-request evidence at validation boundaries so label
  changes are reflected without a cached classification.
- Direct planner, implementer, and reviewer sessions to preserve, capture,
  attach, and verify the visual evidence.
- Add focused tests for 0, 1, and 2+ images, both supported image syntaxes,
  non-frontend work, placeholders, changed labels, and completion evidence.

## Non-goals

- Requiring visual evidence for backend, pipeline, documentation, or dependency
  work that has no UI/UX behavior.
- Building or redesigning a browser capture, image editing, or upload service.
  Agents use the screenshot and platform attachment mechanisms already
  available to their runtime and place the resulting GitHub image references in
  Markdown.
- Requiring two screenshots for every work item merely because a repository
  contains frontend code.
- Adding a database table, feature flag, or asynchronous validation job.
- Storing images, image bytes, prompts, or transcripts in the factory database.

## Approach

### One visual-evidence policy

Add one pure policy beside the server's work-item and run logic. Its inputs are
normalized labels plus an explicit `changesUiUx` signal; its output says whether
the item is frontend-related and why. The generation flow derives that explicit
signal from the owner's idea and selected work-item fields, while pull-request
validation derives it from UI/UX file changes. The labels check is
case-insensitive and trimmed, so `FRONTEND`, `ui`, `UX`, and `accessibility`
all match. Exact spelling remains unchanged when labels are sent to a
provider.

The same module parses one exact level-two `## Before and after` section (from
that heading through the next level-one or level-two heading). It counts both
Markdown image syntax and HTML `<img>` tags only inside that section. It
extracts the before/after label and a non-empty caption or alt text from each
entry, and returns structured problems instead of prose scattered across
callers:

- missing section;
- fewer than two entries;
- an entry that is neither before nor after;
- an entry without descriptive alt text or a caption;
- a placeholder still present when completion evidence is required.

Draft validation allows labeled Markdown-image placeholders whose target is an
explicit placeholder such as `BEFORE_SCREENSHOT_URL` or
`AFTER_SCREENSHOT_URL`; it still counts the entries and requires an instruction
describing what to capture. Completion validation requires at least one
renderable before image and one renderable after image. More images are
allowed. Purely new UI uses a before capture of the absent control, empty
state, or previous screen rather than pretending an old implementation exists.

### Generation and publication

Extend the existing `buildDraftPrompt` rather than introducing another drafting
path. The factory first classifies the available owner input. For
frontend-related generation or enhancement, it asks Copilot to emit the
`## Before and after` section after the normal requirements, with two labeled
placeholder images and concrete capture captions. It also allows the model to
use a frontend-related repository label when that label is already available.

Parsing the drafting response remains schema-based and neutralized. A valid
frontend response must satisfy draft-mode visual validation. A response that
does not receives the existing correction turn, now with the precise missing
visual requirement; a second invalid response fails without becoming a draft.
The owner may still edit the result, so the create endpoint independently runs
the same draft-mode policy immediately before the GitHub write. That preserves
the rule for manual composition, enhanced drafts, and changed labels. The
Issues page surfaces the stable, specific error while retaining the draft for
correction.

### Run and pull-request gates

Run-time reads become fresh classification inputs:

1. The GitHub issue reader includes the live label names.
2. The planner and generated piece issues carry the frontend evidence context
   but do not copy an image into unrelated backend-only pieces.
3. The pull reader includes the live description and labels, and existing
   changed-file reads supply the `changesUiUx` signal.
4. Before a frontend pull request is marked ready or a completed run is
   accepted, completion-mode validation requires actual before and after
   images in the pull-request description and rejects unresolved placeholders.

The validation runs again at each readiness boundary rather than trusting a
previous result. Removing a frontend label can therefore make the rule cease to
apply when no UI/UX behavior is present, while adding such a label or UI change
makes the rule apply immediately. A validation failure leaves the run or pull
request in its existing not-ready/needs-attention path with the shortest useful
reason, not a new state or runtime.

### Agent guidance and evidence handling

The planner prompt explains that frontend plans must reserve screenshot
capture and PR evidence work, without requiring a separate piece when the
capture belongs naturally to the UI implementation. Implementer instructions
require the agent to:

- capture an explicit before state before modifying the UI when possible;
- capture the previous or absent UI state from the existing branch when it
  cannot be captured before editing;
- implement and run the existing UI checks;
- capture the after state in the same viewport and interaction state;
- attach the images through the platform's existing attachment mechanism;
- replace placeholders in the pull-request `## Before and after` section with
  those attachments and descriptive, labeled alt text;
- stop the run from becoming ready while evidence is missing.

Reviewer instructions include visual-evidence validation as part of reviewing a
frontend piece. They must request changes for missing, mislabeled, inaccessible,
or misleading evidence, but they must not invent image data or silently waive
the rule. URLs from untrusted issue and agent text remain neutralized by the
existing Markdown/trust boundary; no screenshot bytes are copied into logs or
events.

```mermaid
flowchart TD
  A["Owner input / live work item"] --> B["Single frontend-related predicate<br/>(labels + UI/UX behavior)"]
  B -->|not frontend| C["Existing generation and validation unchanged"]
  B -->|frontend| D["Require labeled Before and after section"]
  D --> E{"Lifecycle point"}
  E -->|draft / create| F["Allow two descriptive capture placeholders"]
  E -->|PR ready / complete| G["Require renderable Before and After images"]
  F --> H["Publish work item"]
  H --> I["Planner and implementer preserve evidence context"]
  I --> J["Implementer captures, attaches, and replaces placeholders"]
  J --> K["Re-read labels, body, and changed files"]
  K --> G
  G -->|invalid| L["Not ready + clear visual-evidence error"]
  G -->|valid| M["Existing review / ready flow continues"]
```

## Risks and mitigations

- **Keyword or path heuristics can misclassify behavior.** The centralized
  predicate uses exact known labels first and a bounded, explicit UI behavior
  signal from generation or changed paths; tests cover non-frontend cases, and
  no whole-repository content is treated as frontend by default.
- **A placeholder can look like completed evidence.** Draft placeholders use
  unmistakable targets and completion validation rejects them. Before/after
  labels are matched independently from generic image captions.
- **Markdown shape varies.** The parser limits counting to the named section and
  recognizes only the two required syntaxes, avoiding images in other sections
  while accepting both Markdown and HTML.
- **A runtime cannot upload an image.** The rule deliberately does not invent a
  new capture service: instructions name the existing attachment path, and the
  readiness gate fails closed with an actionable message if the agent did not
  attach usable evidence.
- **Labels can change during a run.** Every relevant boundary reads live issue
  and pull-request metadata; validation does not persist a stale boolean.
- **A non-UI screenshot in a frontend issue is insufficient.** Labels must be
  `Before`/`After`, alt text must describe the visual behavior, and the
  completion policy requires both sides rather than just an image count.
- **Neutralization can alter attachment text.** The existing GitHub-text
  neutralizer remains the only trust-boundary transform, and parser tests use
  neutralized provider payloads so validation does not introduce a second
  Markdown sanitizer.

## Verification strategy

Focused colocated Vitest tests will cover:

- classification for all four labels, case and whitespace normalization,
  explicit UI/UX behavior, and backend-only labels/text;
- section detection, the section boundary, Markdown images, HTML images,
  zero/one/two/multiple images, missing before/after, and missing descriptions;
- draft placeholders versus completion placeholders and real image references;
- generate and enhance prompts, successful and corrected drafting responses,
  and a manually edited frontend create request;
- a live label added to or removed from an issue and a UI behavior file change
  affecting pull-request readiness;
- unchanged passing behavior for non-frontend work items and pull requests;
- implementer/reviewer prompt text and the existing issue/PR error surfaces.

The implementation then runs the targeted Vitest files, `npm run check`, and
the coverage commands already defined by the repository. Related work-item
format documentation, the drafting spec, run/agent guidance docs, and any
affected architecture wording are updated in the final piece. No migration is
needed.

## Pieces

```json
{
  "summary": "Centralize frontend classification and before/after screenshot parsing, add the section to Generate with AI and manual work-item validation, then revalidate live issue and pull-request evidence at readiness while instructing agents to capture and attach real screenshots. Drafts may use two labeled capture placeholders; completion requires actual before and after images.",
  "pieces": [
    {
      "id": "visual-evidence-policy",
      "title": "Add the centralized frontend visual-evidence policy",
      "scope": "Add one pure work-item policy for frontend-related classification, exact section extraction, Markdown/HTML image counting, before/after labels, descriptive alt text or captions, and draft-placeholder versus completion validation. Classify normalized frontend, ui, ux, and accessibility labels or an explicit UI/UX behavior signal. Leave prompt, API, and run integration to later pieces, but add focused colocated tests and exported structured errors.",
      "acceptanceChecks": [
        "All four frontend labels classify case-insensitively, while non-frontend labels do not",
        "The parser accepts Markdown and HTML images only inside the named section and rejects 0 or 1 images",
        "Validation distinguishes missing before, missing after, and missing caption or alt text",
        "Draft mode accepts two explicit labeled placeholders and completion mode rejects them for real image references"
      ],
      "dependsOn": []
    },
    {
      "id": "draft-and-create",
      "title": "Require visual evidence in generated and created work items",
      "scope": "Integrate the policy with the existing work-item drafting prompt and response correction, including Generate with AI and Enhance. Validate owner-edited create requests before the existing GitHub write, reusing live labels and keeping non-frontend requests unchanged. Show a concise portal error that retains the draft, and update the work-item format/drafting documentation and its tests. Do not add run or pull-request readiness validation here.",
      "acceptanceChecks": [
        "A generated frontend work item contains the Before and after section with two labeled capture placeholders",
        "A frontend draft or manual create request with 0 or 1 entries receives the precise visual-evidence error and is not published",
        "A non-frontend create request passes without the section",
        "The Issues page retains editable form content after visual validation fails",
        "Drafting and format documentation defines placeholders for new UI, including an absent previous state"
      ],
      "dependsOn": [
        "visual-evidence-policy"
      ]
    },
    {
      "id": "agent-and-pr-evidence",
      "title": "Enforce screenshots in agent runs and pull requests",
      "scope": "Feed the shared policy fresh issue labels, pull-request descriptions, and existing changed-file evidence. Add frontend capture and attachment guidance to planner, implementer, piece issue, and reviewer prompts; validate frontend pull-request completion evidence before the existing ready/merge boundary and reclassify after label changes. Surface an actionable run failure without adding a state. Do not redesign screenshot tooling or change backend-only readiness.",
      "acceptanceChecks": [
        "Agent guidance requires capturing an explicit before state, attaching after evidence, replacing placeholders, and labeling both images",
        "A frontend pull request with missing, placeholder-only, or one-sided evidence cannot become ready",
        "A PR containing at least one real before and one real after image continues through existing readiness",
        "Adding or removing a qualifying live issue label or UI behavior change re-evaluates the rule",
        "Non-frontend pull requests retain their existing readiness behavior"
      ],
      "dependsOn": [
        "draft-and-create"
      ]
    },
    {
      "id": "verify-and-document",
      "title": "Complete edge-case verification and cross-reference documentation",
      "scope": "Add integration-level coverage across drafting, work-item creation, run prompts, live labels, UI-file classification, PR readiness, 0/1/2+ screenshots, and non-frontend behavior. Update the related factory-managed drafting/run specs, work-item format guidance, architecture overview, and ADR references to describe draft placeholders and completion evidence. Keep existing coverage thresholds and do not add persistence, tooling, or unrelated UI.",
      "acceptanceChecks": [
        "Tests demonstrate 0, 1, 2, and more than 2 screenshots in frontend and non-frontend cases",
        "Integration tests prove a changed label and a changed UI/UX file each re-evaluate completion validation",
        "Generate, Enhance, manual create, planner, implementer, reviewer, and ready/merge paths all use the same policy",
        "Type checks, targeted suites, coverage, and documentation agree on placeholder and real-image behavior",
        "No screenshot bytes, prompts, transcripts, tokens, or personal data enter run events or persistence"
      ],
      "dependsOn": [
        "agent-and-pr-evidence"
      ]
    }
  ]
}
```
