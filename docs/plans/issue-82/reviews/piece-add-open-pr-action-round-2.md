# Review: add the Open PR run action

The run detail header renders **Open PR** beside the unchanged **Open issue**
action and only while the current detail contains a pull request. The link
uses `detail.pull.url`, the existing control and external-link icon styling,
native anchor keyboard semantics, and a new-tab link with
`rel="noopener noreferrer"`.

The focused browser test now keeps one mounted page while refreshing from the
initial pull request to a replacement URL, then to `pull: null`. It verifies
the URL update, the absent-link state, and the unchanged issue action. The
implementation does not change persistence, the API contract, lifecycle
behavior, or `RunView.svelte`.

## Verdict

```json
{
  "verdict": "approve",
  "findings": []
}
```
