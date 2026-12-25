# Paste Diff add-on for Google Docs

A Google Workspace add-on that compares a selected passage with a revised version and adds each change as a suggestion. Once installed, it is in the side panel of every Google Doc you can edit.

## Install

This is done once per Google account and takes a few minutes. Nothing is published, and only you can see the add-on.

### 1. Create the script project

1. Go to [script.google.com](https://script.google.com) and choose **New project**. Name it `Paste Diff`.
2. In **Project Settings**, turn on **Show "appsscript.json" manifest file in editor**.
3. In the editor, use **+ > Script** to add two files named `Suggest` and `Diff`. Apps Script adds the `.gs` ending itself.

### 2. Copy the code

Replace everything in each project file with the contents of the file of the same name in this folder, then save.

| File here | File in the project |
| --- | --- |
| `appsscript.json` | `appsscript.json` |
| `Code.gs` | `Code.gs` |
| `Suggest.gs` | `Suggest.gs` |
| `Diff.gs` | `Diff.gs` |

On a Mac, you can copy a file to the clipboard from this folder with a command such as `pbcopy < Code.gs`.

### 3. Install the add-on

1. Choose **Deploy > Test deployments**, then **Install**, then **Done**.
2. Reload a Google Doc and open the side panel at the right edge. If it is hidden, click the small arrow in the bottom right corner.
3. Click the **Paste Diff** icon, a speech bubble with a pencil, and approve access. If Google warns that the app is not verified, choose **Advanced** and continue. The warning appears because the script is your own and Google has not reviewed it.

Google's permission screen covers all of your documents, because the Docs API has no narrower permission that fits. The code opens only the document you are using and sends data only to Google.

### Update or uninstall

To update, paste the changed files into the same project, save, and reload the document. To uninstall, choose **Deploy > Test deployments > Uninstall**.

### Troubleshooting

- **The icon is missing.** Reload the document, and check that it is open in the Google account that installed the add-on.
- **`PERMISSION_DENIED` or "error occurred while reading from storage".** This can happen when several Google accounts are signed in. Use a browser profile or a private window with only one account.

## Use

Select the text to revise, paste the revised version into the box, and press **Suggest changes**. The revision can add, remove, split or merge paragraphs.

Separate the paragraphs of the revised text with blank lines. Single line breaks are treated as wrapped lines, except before list items and around headings. If the text has no blank lines at all, each line can also count as a paragraph, whichever is closer to the number of paragraphs selected.

Google stops a button press after 30 seconds. A revision with many changes shows how far it got and a **Continue** button. Leave the document unedited until all the changes are in.

The last 20 texts are listed under **History**, newest first. **Use again** puts the full text back in the box. The history is stored in your Google account, in the private storage of this script, until you press **Clear history**. Very long texts can shorten the list.

## Limits

- Tables, headers and footnotes are refused.
- Very long selections, of more than about 2,000 words, are refused.
- Passages with images, footnotes, smart chips or existing suggestions are refused.
- Pasted text is treated as plain text, so Markdown symbols such as `**` appear as typed. Heading symbols are removed, and so are list markers when the selection contains a Docs list.
- A temporary named range is added to the document and removed during each use.

## Test

Run `node --test`. The tests use a simulated document and a simulated side panel, not Google Docs.

## License

MIT. See [LICENSE](LICENSE).
