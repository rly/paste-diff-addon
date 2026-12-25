// Google ends a button press after 30 seconds. No request starts after this much time.
const WORK_TIME_MS = 20000;
const HISTORY_LIMIT = 20;
const HISTORY_MAX_CHARS = 150000;
const HISTORY_PREVIEW_CHARS = 300;
// Google stores at most 9 KB per property, and a character can take 4 bytes.
const PROPERTY_PARTS = /[^]{1,2250}/gu;

function onHomepage() {
  return buildCard({});
}

function onSuggest(event) {
  const pasted = readInput(event);
  return respond(pasted, () => {
    const result = suggestChanges(pasted, Date.now() + WORK_TIME_MS);
    saveHistory([pasted, ...loadHistory().filter(entry => entry !== pasted)]);
    return result;
  });
}

function onContinue(event) {
  return respond(readInput(event), () => continueChanges(Date.now() + WORK_TIME_MS));
}

function onUseAgain(event) {
  const entry = loadHistory()[Number(event.commonEventObject.parameters.index)];
  return updateCard({ text: entry });
}

function onClearHistory(event) {
  saveHistory([]);
  return updateCard({ text: readInput(event) });
}

function readInput(event) {
  const input = (event.commonEventObject.formInputs || {}).text;
  return input ? input.stringInputs.value[0] : '';
}

/** Runs the work of a button and shows its result. The text stays in the box after an error. */
function respond(text, work) {
  try {
    const { sent, total, busy } = work();
    if (sent === total) {
      return updateCard({ message: `Suggested ${total} ${total === 1 ? 'change' : 'changes'}.` });
    }
    const wait = busy ? 'Google limits edits per minute, so wait a minute, then press' : 'Press';
    return updateCard({
      message: `${sent} of ${total} changes suggested so far. ${wait} Continue for the rest. Leave the document unedited until then.`,
      unfinished: true,
    });
  } catch (error) {
    return updateCard({ text, message: error.message, isError: true });
  }
}

function updateCard(state) {
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(buildCard(state)))
    .build();
}

function buildCard({ text = '', message, isError, unfinished }) {
  const main = CardService.newCardSection()
    .addWidget(CardService.newTextParagraph()
      .setText('Select a passage in the document, then paste its revised version here.'))
    .addWidget(CardService.newTextInput()
      .setFieldName('text').setTitle('Revised text').setMultiline(true).setValue(text))
    .addWidget(CardService.newButtonSet()
      .addButton(newButton('Suggest changes', 'onSuggest')
        .setTextButtonStyle(CardService.TextButtonStyle.FILLED)));
  if (message) {
    const status = escapeHtml(message);
    main.addWidget(CardService.newTextParagraph()
      .setText(isError ? `<font color="#b3261e">${status}</font>` : status));
  }
  if (unfinished) {
    main.addWidget(CardService.newButtonSet().addButton(newButton('Continue', 'onContinue')));
  }
  const card = CardService.newCardBuilder().addSection(main);
  const history = loadHistory();
  if (history.length > 0) card.addSection(buildHistory(history));
  return card.build();
}

function buildHistory(history) {
  const section = CardService.newCardSection().setHeader('History');
  history.forEach((entry, index) => {
    const preview = entry.length > HISTORY_PREVIEW_CHARS
      ? `${entry.slice(0, HISTORY_PREVIEW_CHARS)}…` : entry;
    section
      .addWidget(CardService.newTextParagraph().setText(escapeHtml(preview)))
      .addWidget(CardService.newButtonSet()
        .addButton(newButton('Use again', 'onUseAgain', { index: String(index) })));
  });
  return section.addWidget(CardService.newButtonSet()
    .addButton(newButton('Clear history', 'onClearHistory')));
}

function newButton(label, functionName, parameters = {}) {
  return CardService.newTextButton().setText(label).setOnClickAction(
    CardService.newAction().setFunctionName(functionName).setParameters(parameters)
      .setLoadIndicator(CardService.LoadIndicator.SPINNER));
}

const escapeHtml = text => text
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');

function loadHistory() {
  const saved = PropertiesService.getUserProperties().getProperties();
  let json = '';
  for (let i = 0; saved[`history-${i}`]; i++) json += saved[`history-${i}`];
  return json ? JSON.parse(json) : [];
}

/** Saves the newest texts that fit, split over several properties. */
function saveHistory(texts) {
  const kept = texts.slice(0, HISTORY_LIMIT);
  while (JSON.stringify(kept).length > HISTORY_MAX_CHARS) kept.pop();
  const parts = {};
  JSON.stringify(kept).match(PROPERTY_PARTS).forEach((part, i) => { parts[`history-${i}`] = part; });
  PropertiesService.getUserProperties().setProperties(parts, true);
}
