const { originOf } = require('./urls');

// Herkunft, für die Aven nachfragen und eine Entscheidung merken kann. Opake Herkünfte (lokale Dateien,
// data:, about:blank) heissen alle "null": Eine dort gemerkte Entscheidung gälte für jede lokale Datei,
// auch für Avens eigene Seiten. Solche Anfragen lehnt Aven ab, ohne zu fragen.
function permissionOrigin(url) {
  const origin = originOf(url);
  return origin && origin !== 'null' ? origin : null;
}

// Entscheidet jede Berechtigungsanfrage genau einmal: sofort, aus einer gemerkten Entscheidung oder
// nach Rückfrage. Scheitert der Dialog, bekommt die Seite trotzdem eine Antwort (abgelehnt).
//   allowed          Set der Berechtigungen, die ohne Frage gelten
//   asked            { berechtigung: 'Text für die Rückfrage' }
//   savedDecision    (origin, permission) -> true | false | undefined
//   remember         (origin, permission, allow) -> merkt die Entscheidung
//   showMessageBox   (options) -> Promise<{ response, checkboxChecked }>
function createPermissionRequestHandler({ allowed, asked, savedDecision, remember, showMessageBox }) {
  return (_wc, permission, callback, details) => {
    if (allowed.has(permission)) return callback(true);
    const label = asked[permission];
    if (!label) return callback(false);
    const origin = permissionOrigin(details.requestingUrl);
    if (!origin) return callback(false);
    const saved = savedDecision(origin, permission);
    if (typeof saved === 'boolean') return callback(saved);
    let answered = false;
    const answer = (allow) => {
      if (answered) return;
      answered = true;
      callback(allow);
    };
    Promise.resolve()
      .then(() => showMessageBox({
        type: 'question', buttons: ['Erlauben', 'Blockieren'], defaultId: 1, cancelId: 1,
        message: `${new URL(origin).host} möchte auf ${label} zugreifen.`,
        checkboxLabel: 'Entscheidung für diese Website merken',
      }))
      .then(({ response, checkboxChecked }) => {
        const allow = response === 0;
        answer(allow);
        if (checkboxChecked) remember(origin, permission, allow);
      })
      .catch(() => answer(false));
  };
}

module.exports = { createPermissionRequestHandler, permissionOrigin };
