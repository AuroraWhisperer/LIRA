'use strict';

const { checkLocalInput } = require('./safety');

const MAX_EXCHANGES = 20;
const MAX_PART_CHARACTERS = 500;
const MAX_HISTORY_CHARACTERS = 12000;

// Only immutable pairs produced here can carry a safety check across delivery.
const checkedLengths = new WeakMap();

function checkedPart(raw) {
  if (typeof raw !== 'string' || !checkLocalInput(raw).allowed) return null;
  const text = raw.trim();
  if (!text) return null;
  const characters = Array.from(text);
  const truncated = characters.length > MAX_PART_CHARACTERS;
  const stored = truncated ? characters.slice(0, MAX_PART_CHARACTERS).join('') : text;
  if (stored !== raw && !checkLocalInput(stored).allowed) return null;
  return { text: stored, length: Math.min(characters.length, MAX_PART_CHARACTERS), truncated };
}

function normalizeConversationContext(value) {
  if (!value || typeof value !== 'object') return null;
  const history = value.exchanges;
  const source = Array.isArray(history) ? history : [value];
  if (!source.length) return null;
  let truncated = value.truncated === true || source.length > MAX_EXCHANGES;
  const selected = source.length > MAX_EXCHANGES ? [source[0], ...source.slice(-(MAX_EXCHANGES - 1))] : source;
  const exchanges = [];
  for (const exchange of selected) {
    if (checkedLengths.has(exchange)) {
      exchanges.push(exchange);
      continue;
    }
    const question = checkedPart(exchange?.question);
    if (!question) return null;
    const answer = checkedPart(exchange?.answer);
    if (!answer) return null;
    truncated ||= question.truncated || answer.truncated;
    const pair = Object.freeze({ question: question.text, answer: answer.text });
    // Clipping can expose trailing whitespace that the next normalization trims.
    if (pair.question === pair.question.trimEnd() && pair.answer === pair.answer.trimEnd()) {
      checkedLengths.set(pair, question.length + answer.length);
    }
    exchanges.push(pair);
  }
  const length = exchange => checkedLengths.get(exchange)
    ?? (Array.from(exchange.question).length + Array.from(exchange.answer).length);
  let total = exchanges.reduce((sum, exchange) => sum + length(exchange), 0);
  while (exchanges.length > 2 && total > MAX_HISTORY_CHARACTERS) {
    total -= length(exchanges[1]);
    exchanges.splice(1, 1);
    truncated = true;
  }
  return Object.freeze({
    version: 2,
    sessionId: typeof value.sessionId === 'string' ? value.sessionId.slice(0, 80) : '',
    exchanges: Object.freeze(exchanges),
    truncated,
  });
}

function appendConversationExchange(context, question, answer, sessionId) {
  const previous = normalizeConversationContext(context);
  return normalizeConversationContext({
    sessionId: previous?.sessionId || sessionId,
    exchanges: [...(previous?.exchanges || []), { question, answer }],
    truncated: previous?.truncated,
  });
}

module.exports = { normalizeConversationContext, appendConversationExchange };
