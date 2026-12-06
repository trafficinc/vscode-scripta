'use strict';

// A source scanner for editor assistance, not a parser or a semantic checker.
// Keep offsets in JavaScript's UTF-16 units, just like VS Code documents.
function tokenize(source) {
  const tokens = [];
  const pattern = /\s+|#[^\r\n]*|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|\$[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*|::|->|\.\.\.|[^]/g;
  for (const match of source.matchAll(pattern)) {
    const text = match[0];
    if (/^(?:\s|#|\/\/|\/\*)/.test(text)) continue;
    tokens.push({ text, start: match.index, end: match.index + text.length });
  }
  return tokens;
}

function pairs(tokens) {
  const result = new Map();
  const stack = [];
  const closing = { ')': '(', ']': '[', '}': '{' };
  tokens.forEach((token, index) => {
    if (['(', '[', '{'].includes(token.text)) stack.push(index);
    else if (closing[token.text] && tokens[stack.at(-1)]?.text === closing[token.text]) {
      const open = stack.pop();
      result.set(open, index);
    }
  });
  return result;
}

function scanDocument(source) {
  const tokens = tokenize(source);
  const matching = pairs(tokens);
  const declarations = [];
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i];
    if (!['function', 'class', 'interface'].includes(keyword.text)) continue;
    const name = tokens[i + 1];
    const named = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name?.text ?? '');
    if (keyword.text !== 'function' && !named) continue;
    let cursor = i + (named ? 2 : 1);
    const parameters = [];
    let signatureEnd = named ? name.end : keyword.end;
    if (keyword.text === 'function') {
      if (tokens[cursor]?.text !== '(') continue;
      const close = matching.get(cursor);
      if (close === undefined) continue;
      let begin = cursor + 1;
      for (let p = begin; p <= close; p++) {
        if (p === close || tokens[p].text === ',') {
          const part = tokens.slice(begin, p);
          const binding = part.find(t => t.text.startsWith('$'));
          if (binding) parameters.push({ name: binding.text, label: source.slice(tokens[begin].start, tokens[p - 1].end),
            optional: part.some(t => t.text === '=' || t.text === '...') });
          begin = p + 1;
        } else if (matching.has(p)) p = matching.get(p);
      }
      signatureEnd = tokens[close].end;
      cursor = close + 1;
    }
    while (cursor < tokens.length && !['{', ';', '}'].includes(tokens[cursor].text)) cursor++;
    const body = tokens[cursor]?.text === '{' ? cursor : undefined;
    const end = body === undefined ? (tokens[cursor]?.end ?? signatureEnd)
      : (tokens[matching.get(body)]?.end ?? source.length);
    if (keyword.text === 'function' && body !== undefined) signatureEnd = tokens[body].start;
    declarations.push({ name: named ? name.text : undefined, kind: keyword.text,
      start: keyword.start, nameStart: named ? name.start : keyword.start,
      nameEnd: named ? name.end : keyword.end, end,
      bodyStart: body === undefined ? end : tokens[body].start,
      parameters, signature: source.slice(named ? name.start : keyword.start, signatureEnd).trim() });
  }
  for (const declaration of declarations) {
    declaration.parent = declarations.filter(other => other !== declaration && other.bodyStart < declaration.start
      && other.end >= declaration.end).sort((a, b) => b.start - a.start)[0];
  }
  return { tokens, declarations };
}

function visibleDeclarations(analysis, offset) {
  return analysis.declarations.filter(declaration => declaration.name && (!declaration.parent
    || declaration.parent.kind === 'function' && declaration.parent.bodyStart < offset && offset < declaration.parent.end));
}

function registerDocumentOutline(vscode, context, analyze) {
  context.subscriptions.push(vscode.languages.registerDocumentSymbolProvider({ language: 'scripta' }, {
    provideDocumentSymbols(document, token) {
      if (token.isCancellationRequested) return [];
      const { declarations } = analyze(document);
      const symbols = new Map();
      const roots = [];
      for (const declaration of declarations) {
        if (!declaration.name) continue;
        const kind = declaration.kind === 'class' ? vscode.SymbolKind.Class : declaration.kind === 'interface'
          ? vscode.SymbolKind.Interface : ['class', 'interface'].includes(declaration.parent?.kind)
            ? vscode.SymbolKind.Method : vscode.SymbolKind.Function;
        const symbol = new vscode.DocumentSymbol(declaration.name, declaration.kind === 'function' ? declaration.signature : '', kind,
          new vscode.Range(document.positionAt(declaration.start), document.positionAt(declaration.end)),
          new vscode.Range(document.positionAt(declaration.nameStart), document.positionAt(declaration.nameEnd)));
        symbols.set(declaration, symbol);
        let parent = declaration.parent;
        while (parent && !symbols.has(parent)) parent = parent.parent;
        if (parent) symbols.get(parent).children.push(symbol);
        else roots.push(symbol);
      }
      return roots;
    },
  }));
}

module.exports = { tokenize, scanDocument, visibleDeclarations, registerDocumentOutline };
