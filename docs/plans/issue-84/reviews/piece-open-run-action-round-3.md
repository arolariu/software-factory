# Review: Open run action, round 3

The action, accessibility, navigation, and checks-removal coverage remain in
place. The new test covers delayed and failed overview reads. The prior
visual-evidence finding remains unresolved; the PR has no attached screenshots
or visual-evidence section.

```json
{
  "schemaVersion": 2,
  "pieceId": "open-run-action",
  "round": 3,
  "headSha": "be68d6962cbbe6df13475357bab5b7bac9af065c",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "PullRequestsPage.svelte uses a Run column; WorkPages.test.ts:1181-1193 verifies no Checks heading, filter, or checks fetch."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "PullRequestsPage.svelte:284-285 encodes the run ID; WorkPages.test.ts:1155-1174 covers completed and active runs, and AppShell.test.ts:1139-1176 follows the route."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "control-room-client.ts:54-63 sorts matching runs by creation time; WorkPages.test.ts:1155-1173 and AppShell.test.ts:1159-1175 verify the newest match."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "PullRequestsPage.svelte:286-288 renders an unlinked disabled button with an explanation; WorkPages.test.ts:1175-1179 covers a manual PR."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "PullRequestsPage.svelte:271-287 supplies the repository-and-PR label; WorkPages.test.ts:1183-1189 checks keyboard activation and focus visibility."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "WorkPages.test.ts:1152-1193 covers linked and disabled states; the PR diff removes the checks schema, route, and provider readers."
    },
    {
      "index": 7,
      "status": "fail",
      "evidence": "The PR body has no attached before/after screenshots or visual-evidence section; the round 2 finding remains unresolved."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 7,
      "path": "docs/plans/issue-84/plan.md",
      "line": 111,
      "summary": "The pull request lacks the required attached and captioned before and after screenshots.",
      "suggestion": "Capture the Checks UI before and both Open run states after at the same viewport, attach both images to the PR, and provide accessible captions in its visual-evidence section."
    }
  ]
}
```
