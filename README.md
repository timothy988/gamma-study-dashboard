# Study Dashboard — Gamma Extension

Study Dashboard is a read-only Gamma extension for reviewing folders, labels,
PDF coverage, highlights, notes, and existing Mermaid diagrams. It also
provides a lightweight local SM-2 review schedule.

The extension does not call AI and never writes to Gamma blocks. Review history
is stored only in the browser's `localStorage`.

## Features

- Browse all folders and labels, or focus on a single folder or label.
- Include pages that are not assigned to a folder in the **Unfiled** group.
- View totals for pages, highlights, notes, diagrams, PDF coverage, and reviews
  that are due.
- See per-group statistics, latest activity, PDF coverage, and Mermaid diagrams.
- Search groups and pages, sort by name or activity, and filter reviews due.
- Expand page lists and open pages directly in Gamma.
- Mark a group as reviewed using a lightweight local SM-2 schedule.
- Find a chapter by entering start and end markers and inspect its page range.

## Permissions and services

The extension does not request the `ai` permission and does not use AI models.
It reads data through the current Gamma session from:

- `/api/blocks/root/children` for folders, labels, and pages;
- `/api/blocks/{id}/subtree` for the blocks inside each page;
- `/api/pdf-info/{hash}` for PDF page counts when available;
- `/api/annotations?scope=home&state=all&format=json` for annotation coverage.

The only persistent state is local SM-2 review data, stored under:

```text
timothy988.study-dashboard:<workspace>
```

Review data is not synchronized between devices and is not written to Gamma.

## Usage

1. Enable the extension in Gamma.
2. Open **Study Dashboard**.
3. Choose **All**, **Folder**, or **Label**.
4. Search, sort, or filter the groups as needed.
5. After reviewing a group, click **Mark as reviewed**.

## Installation

Install the extension through Gamma's **Add from GitHub…** flow using this
repository. The manifest in `gamma.json` exposes the `dashboard` tab view.

## Project structure

- `gamma.json` — extension manifest and dashboard view.
- `ui.js` — read-only browser UI and Gamma API integration.
- `ui.css` — scoped styles for light and dark Gamma themes.
- `gamma.schema.json` — manifest schema for the Gamma editor.
- `LICENSE` — MIT license.

## Development

The extension is plain JavaScript and CSS with no build step. After changing
`ui.js` or `ui.css`, reload the extension or refresh Gamma. It has no Python or
server-side components.
