const TELEGRAM_TEXT_LIMIT = 4096;
const DIGEST_TEXT_LIMIT = 4000;
const EXCERPT_TEXT_LIMIT = 350;
const EXCERPT_LINE_LIMIT = 5;
const GITHUB = 'https://github.com';
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const decodedEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const htmlBlocks = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'ol', 'p',
  'pre', 'section', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'
]);
const quoteMarker = /[ \t]*>[ \t]?/y;
const listStart = /^([-+*]|\d{1,9}[.)])(?=[ \t]|$)([ \t]*)/;
const thematicBreak = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,})$/;
const fenceMarker = /^(`{3,}|~{3,})/;
const fenceEnd = /^(?:`+|~+)$/;
const htmlTag = /<\/?([a-z][\w-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/iy;
const textToken = /[^<`\n]+|`+|[<\n]/y;
const blankLine = /\n[ \t>]*(?=\n|$)/y;

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, character => entities[character]);
}

function clip(text, max, suffix = '…') {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  // Measure UTF-16 before escaping and keep grapheme clusters whole.
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > max - suffix.length) break;
    end = index + segment.length;
  }
  return text.slice(0, end) + suffix;
}

function clean(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).toWellFormed().replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
}

function endColumn(text, column) {
  if (!text.includes('\t')) return column + text.length;
  for (const character of text) {
    column += character === '\t' ? 4 - column % 4 : 1;
  }
  return column;
}

function stripQuotes(line, quoteLimit = Infinity) {
  let depth = 0;
  let column = 0;
  let padding = 0;
  let offset = 0;
  while (depth < quoteLimit) {
    quoteMarker.lastIndex = offset;
    const match = quoteMarker.exec(line);
    if (!match) break;
    const prefix = match[0];
    const markerIndex = prefix.indexOf('>');
    const markerColumn = endColumn(prefix.slice(0, markerIndex), column + padding);
    if (markerColumn - column > 3) break;
    const afterMarker = markerColumn + 1;
    const spacing = prefix.slice(markerIndex + 1);
    column = afterMarker + spacing.length;
    padding = endColumn(spacing, afterMarker) - column;
    offset = quoteMarker.lastIndex;
    depth += 1;
  }
  return { depth, column, content: ' '.repeat(padding) + line.slice(offset) };
}

function parseLinePrefix(content, column, depth) {
  const leading = /^[ \t]*/.exec(content)[0];
  const leadingColumn = endColumn(leading, column);
  const indent = leadingColumn - column;
  const text = content.slice(leading.length);
  const item = thematicBreak.test(text) ? null : listStart.exec(text);
  const listMarker = item?.[1];
  const markerEnd = leadingColumn + (listMarker?.length ?? 0);
  const padding = endColumn(item?.[2] ?? '', markerEnd) - markerEnd;
  // With wider padding, a list's content starts one column after its marker.
  const listIndent = markerEnd - column + (padding > 4 || !padding ? 1 : padding);
  const fenceText = text.slice(item?.[0].length ?? 0);
  const marker = padding <= 4 ? fenceMarker.exec(fenceText)?.[1] : undefined;
  const validMarker = marker?.[0] !== '`' || !fenceText.includes('`', marker.length);
  return { depth, indent, listMarker, listIndent, marker: validMarker ? marker : undefined };
}

function indexLines(text) {
  const lines = new Map();
  let offset = 0;
  for (const line of text.split('\n')) {
    const { depth, column, content } = stripQuotes(line);
    const start = offset + line.length + 1;
    if (content.trim()) {
      const paragraphBoundary = /^[ \t]*<(?:!--|\/?details(?=[\s/>]))/i.test(content);
      lines.set(offset, { ...parseLinePrefix(content, column, depth), start, paragraphBoundary });
    }
    offset = start;
  }
  return lines;
}

function advanceList(line, active, rawDetails) {
  // Blank lines are absent from the line index. Only an outdent ends an active item.
  while (active && (line.depth < active.depth || (line.depth === active.depth && line.indent < active.indent))) {
    active = active.parent;
  }
  const parentIndent = active?.depth === line.depth ? active.indent : 0;
  if (line.indent - parentIndent > 3) return { active, fenceIndent: null };
  if (line.listMarker && !rawDetails) {
    active = { depth: line.depth, indent: line.listIndent, parent: active };
    return { active, fenceIndent: line.listIndent };
  }
  return { active, fenceIndent: rawDetails ? null : parentIndent };
}

function indexInlineCode(text, offset, lines, active) {
  const ends = new Map();
  const previousTicks = new Map();
  let line = lines.get(text.lastIndexOf('\n', offset - 1) + 1);
  while (line) {
    for (const match of text.slice(offset, line.start - 1).matchAll(/`+/g)) {
      const length = match[0].length;
      const start = offset + match.index;
      const previous = previousTicks.get(length);
      if (previous !== undefined) ends.set(previous, start);
      previousTicks.set(length, start);
    }
    offset = line.start;
    if (line.paragraphBoundary) break;
    line = lines.get(offset);
    if (!line || line.paragraphBoundary) break;
    // The persistent list stack lets lookahead use the renderer's fence rules
    // without changing the state the renderer will use when it reaches the line.
    const next = advanceList(line, active, false);
    active = next.active;
    if (line.marker && next.fenceIndent !== null) break;
  }
  return { ends, limit: offset };
}

function readFence(text, { depth, marker, containerIndent, start }) {
  const lines = [];
  let offset = start;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const end = newline === -1 ? text.length : newline;
    const { depth: lineDepth, column, content } = stripQuotes(text.slice(offset, end), depth);
    const leading = /^[ \t]*/.exec(content)[0];
    const indent = endColumn(leading, column) - column;
    if (lineDepth < depth || (indent < containerIndent && content.trim())) break;
    offset = end + 1;
    const delimiter = content.slice(leading.length).trimEnd();
    if (indent - containerIndent <= 3 && delimiter.startsWith(marker) && fenceEnd.test(delimiter)) break;
    lines.push(content);
  }
  return { offset, code: lines.join('\n') };
}

function quotedDetailsEnd(text, offset, ticks) {
  const start = offset + ticks.length;
  if (text[start] !== '<' || text[offset - 1] === '\\') return start;
  htmlTag.lastIndex = start;
  const match = htmlTag.exec(text);
  if (match?.[1].toLowerCase() !== 'details' || match[0].includes('\n')) return start;
  const closingTick = start + match[0].length;
  const end = closingTick + ticks.length;
  return text.startsWith(ticks, closingTick) && text[end] !== '`' ? end : start;
}

function stripHtml(text, storeCode) {
  const lines = indexLines(text);
  let activeList = null;
  let inline = { ends: new Map(), limit: 0 };
  const visible = [];
  let detailsDepth = 0;
  let rawDetails = false;
  let offset = 0;
  while (offset < text.length) {
    const line = lines.get(offset);
    if (line) {
      const next = advanceList(line, activeList, rawDetails);
      activeList = next.active;
      if (line.marker && next.fenceIndent !== null) {
        // Advance over fence-like lines in the code without indexing them again.
        const block = readFence(text, { ...line, containerIndent: next.fenceIndent });
        if (!detailsDepth && block.code) {
          if (line.listMarker) visible.push(line.listMarker + ' ');
          visible.push(storeCode(block.code), '\n');
        }
        offset = block.offset;
        continue;
      }
    }
    if (text.startsWith('<!--', offset)) {
      const end = text.indexOf('-->', offset + 4);
      offset = end === -1 ? text.length : end + 3;
      continue;
    }
    htmlTag.lastIndex = offset;
    const tagMatch = text[offset] === '<' ? htmlTag.exec(text) : null;
    if (!tagMatch) {
      textToken.lastIndex = offset;
      const [token] = textToken.exec(text);
      if (rawDetails && token === '\n') {
        blankLine.lastIndex = offset;
        if (blankLine.test(text)) rawDetails = false;
      }
      if (rawDetails && token[0] === '`') {
        // Keep a directly quoted details tag literal, but let stray backticks
        // leave subsequent raw HTML tags for the scanner.
        offset = quotedDetailsEnd(text, offset, token);
        continue;
      }
      if (token[0] === '`' && offset >= inline.limit) {
        inline = indexInlineCode(text, offset, lines, activeList);
      }
      const end = inline.ends.get(offset);
      if (end !== undefined && text[offset - 1] !== '\\') {
        if (!detailsDepth) {
          const code = text.slice(offset + token.length, end).replace(/\n/g, ' ');
          visible.push(storeCode(code));
        }
        offset = end + token.length;
      } else {
        if (!detailsDepth) visible.push(token);
        offset += token.length;
      }
      continue;
    }
    const [token, tagName] = tagMatch;
    offset += token.length;
    const tag = tagName.toLowerCase();
    const closing = token.startsWith('</');
    if (tag === 'details') {
      if (closing) {
        detailsDepth = Math.max(0, detailsDepth - 1);
      } else {
        detailsDepth += 1;
        // A blank line ends raw HTML and allows Markdown inside the details body.
        rawDetails = true;
      }
      if (!detailsDepth) {
        rawDetails = false;
        visible.push('\n');
      }
    } else if (!detailsDepth && htmlBlocks.has(tag)) {
      visible.push(tag === 'li' && !closing ? '\n• ' : '\n');
    }
  }
  return visible.join('');
}

function decodeHtml(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (entity, value) => {
    const key = value.toLowerCase();
    if (key[0] !== '#') return decodedEntities[key];
    const code = key[1] === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : entity;
  });
}

function cleanExcerpt(value, maxLength) {
  const codeLiterals = [];
  const text = stripHtml(clean(value), code => {
    // clean() removes null characters from the input before placeholders are inserted.
    codeLiterals.push(code);
    return `\u0000${codeLiterals.length - 1}\u0000`;
  })
    .replace(/^•[ \t]*\n\s*(?=[^\s•])/gm, '• ')
    .replace(/^[ \t]*(?:`{3,}|~{3,}).*$/gm, '')
    .replace(/^[ \t]*\[[^\]\n]+\]:[^\n]*$/gm, '')
    .replace(/!?\[([^\]\n]+)\]\((?:<[^>\n]*>|[^()<>\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/!?\[([^\]\n]+)\]\[[^\]\n]*\]/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/gm, '$1')
    .replace(/^[ \t]*(?:[-=]{2,}|(?:[*_-][ \t]*){3,})[ \t]*$/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-+*][ \t]+/gm, '• ')
    .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/(?<!\w)([*_])(?=\S)([^\n]*?\S)\1(?!\w)/g, '$2');

  const lines = decodeHtml(text)
    .replace(/\u0000(\d+)\u0000/g, (_, index) => codeLiterals[index])
    .split(/[\r\n\u2028\u2029]/)
    .map(line => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  const excerpt = lines.slice(0, EXCERPT_LINE_LIMIT).join('\n');
  return clip(excerpt + (lines.length > EXCERPT_LINE_LIMIT ? '…' : ''), maxLength)
    .replace(/\s+…$/, '…');
}

function line(value, max, suffix) {
  return clip(clean(value).replace(/[\n\u2028\u2029]/g, ' '), max, suffix);
}

function githubUrl(value) {
  if (typeof value !== 'string' || value.length > 1000 ||
      !/^https:\/\/github\.com\//i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.pathname === '/' || url.href.length > 1000 ? null : url.href;
  } catch {
    return null;
  }
}

function repoPath(fullName) {
  const [owner, name, extra] = fullName.split('/');
  if (extra !== undefined || !LOGIN.test(owner) || !name ||
      !/^[a-z\d_.-]{1,100}$/i.test(name) || name === '.' || name === '..') return null;
  return `${GITHUB}/${owner}/${name}`;
}

function profileUrl(login) {
  if (typeof login !== 'string') return null;
  if (LOGIN.test(login)) return `${GITHUB}/${login}`;
  if (login.endsWith('[bot]') && LOGIN.test(login.slice(0, -5))) {
    return `${GITHUB}/apps/${login.slice(0, -5)}`;
  }
  return null;
}

function positiveId(value) {
  return (typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,19}$/.test(value);
}

function anchor(text, href) {
  const label = escapeHtml(text);
  return href ? `<a href="${escapeHtml(href)}">${label}</a>` : label;
}

function formatMessage(event, p) {
  const repo = p?.repository?.full_name;
  if (typeof repo !== 'string' || !repo) return null;
  const item = p.issue || p.pull_request;
  const actions = { issues:['opened','closed','reopened'], issue_comment:['created'], pull_request:['opened','closed','reopened','review_requested'], pull_request_review:['submitted'], star:['created'] };
  const hasActions = Object.hasOwn(actions, event);
  if (hasActions && !actions[event].includes(p.action)) return null;
  if (event === 'push' && !(Array.isArray(p.commits) && p.commits.length)) return null;
  const check = event === 'check_run' ? p.check_run : p.workflow_run;
  const isCheck = event === 'check_run' || event === 'workflow_run';
  if (isCheck && !(p.action === 'completed' && ['failure','timed_out','cancelled'].includes(check?.conclusion))) return null;
  if (!hasActions && !isCheck && event !== 'push') return null;

  const badges = {
    issues: {opened:'🔵 ISSUE OPENED',closed:'🟢 ISSUE CLOSED',reopened:'🟡 ISSUE REOPENED'},
    pull_request: {opened:'🔀 PR OPENED',closed:p.pull_request?.merged ? '🟣 PR MERGED' : '🔴 PR CLOSED',reopened:'🟡 PR REOPENED',review_requested:'👀 REVIEW REQUESTED'}
  };
  const badge = badges[event]?.[p.action] || {issue_comment:'💬 NEW COMMENT',pull_request_review:'📝 REVIEW SUBMITTED',push:'📦 PUSH',star:'⭐ NEW STAR',check_run:'❌ CHECK FAILED',workflow_run:'❌ WORKFLOW FAILED'}[event];

  const canonicalRepo = repoPath(repo);
  const repoUrl = githubUrl(p.repository.html_url) || canonicalRepo;
  const itemType = p.pull_request || p.issue?.pull_request ? 'pull' : 'issues';
  const canonicalItem = canonicalRepo && positiveId(item?.number)
    ? `${canonicalRepo}/${itemType}/${item.number}` : null;
  const itemUrl = githubUrl(item?.html_url) || githubUrl(p.issue?.pull_request?.html_url) || canonicalItem;
  const login = typeof p.sender?.login === 'string' ? p.sender.login : '';
  const author = login ? line(login, 200) : line(p.pusher?.name, 200) || 'Unknown';
  const authorLabel = event === 'star' || event === 'issue_comment' ? 'From' : event === 'push' ? 'Pusher' : 'Author';

  const lines = [];
  let length = 0;
  function add(text, html = escapeHtml(text)) {
    length += text.length + (lines.length ? 1 : 0);
    lines.push(html);
  }
  function addLink(prefix, text, href) {
    add(prefix + text, escapeHtml(prefix) + anchor(text, href));
  }

  add(badge, `<b>${escapeHtml(badge)}</b>`);
  add('');
  addLink('📁 ', line(repo, 200), repoUrl);
  const number = line(item?.number, 40);
  const itemLabel = [number ? `#${number}` : '', line(item?.title, 500)].filter(Boolean).join(' — ');
  if (itemLabel) addLink('', itemLabel, itemUrl);
  addLink(`👤 ${authorLabel}: `, author, profileUrl(login));
  if (event === 'star' && p.repository.stargazers_count != null) {
    add(`🌟 Total Stars: ${line(p.repository.stargazers_count, 40)}`);
  }

  let body;
  let detail;
  let eventUrl = itemUrl;
  if (event === 'issue_comment') {
    body = p.comment?.body;
    eventUrl = githubUrl(p.comment?.html_url) ||
      (canonicalItem && positiveId(p.comment?.id) ? `${canonicalItem}#issuecomment-${p.comment.id}` : itemUrl);
  } else if (event === 'pull_request_review') {
    detail = p.review?.state;
    eventUrl = githubUrl(p.review?.html_url) ||
      (canonicalItem && positiveId(p.review?.id) ? `${canonicalItem}#pullrequestreview-${p.review.id}` : itemUrl);
  } else if (event === 'pull_request' && p.action === 'review_requested') {
    detail = p.requested_reviewer?.login || p.requested_team?.name;
  } else if (event === 'push') {
    const ref = line(p.ref, 200).replace(/^refs\/heads\//, '');
    if (ref) add(`🌿 Branch: ${ref}`);
    add(`📝 Commits: ${p.commits.length}`);
    detail = p.commits.slice(0, 3).map(commit => {
      const firstLine = typeof commit?.message === 'string' ? commit.message.split(/[\r\n]/, 1)[0] : '';
      return [line(commit?.id, 7, ''), line(firstLine, 200)].filter(Boolean).join(' ');
    }).filter(Boolean).join('\n');
    eventUrl = githubUrl(p.compare) || githubUrl(p.head_commit?.url) || githubUrl(p.commits.at(-1)?.url);
  } else if (isCheck) {
    detail = [line(check?.name, 500), line(check?.conclusion, 40)].filter(Boolean).join(' — ');
    eventUrl = githubUrl(check.html_url);
    if (!eventUrl && event === 'check_run') eventUrl = githubUrl(check.details_url);
    if (!eventUrl && event === 'workflow_run' && canonicalRepo && positiveId(check.id)) {
      eventUrl = `${canonicalRepo}/actions/runs/${check.id}`;
    }
  } else if ((event === 'issues' || event === 'pull_request') && p.action !== 'closed') {
    body = item?.body;
  }

  const time = new Date().toLocaleString('uk-UA', {timeZone:'Europe/Kyiv',hour:'2-digit',minute:'2-digit',day:'2-digit',month:'2-digit'});
  const timestamp = `🕐 ${time} (Kyiv)`;
  const eventLabel = 'Open on GitHub';
  const eventPrefix = '🔗 ';
  const showEventLink = eventUrl && eventUrl !== repoUrl && (!itemLabel || eventUrl !== itemUrl);
  const footerLength = 2 + timestamp.length + (showEventLink ? eventPrefix.length + eventLabel.length + 1 : 0);
  const detailPrefix = '📖 ';
  const available = TELEGRAM_TEXT_LIMIT - length - footerLength - detailPrefix.length - 2;
  const excerpt = body == null
    ? clip(clean(detail), Math.min(1500, available))
    : cleanExcerpt(body, Math.min(EXCERPT_TEXT_LIMIT, available));
  if (excerpt) {
    add('');
    add(detailPrefix + excerpt);
  }
  add('');
  if (showEventLink) addLink(eventPrefix, eventLabel, eventUrl);
  add(timestamp);
  return { text: lines.join('\n'), length, previewUrl: event === 'star' ? repoUrl : undefined };
}

function format(event, payload) {
  return formatMessage(event, payload)?.text ?? null;
}

function appendToDigest(message, part) {
  if (!part || message.length + part.length + 2 > DIGEST_TEXT_LIMIT) return null;
  const text = message.text + '\n\n' + part.text;
  // The Bot API also checks the UTF-8 size of the input before parsing.
  if (Buffer.byteLength(text) > 32768) return null;
  return { text, length: message.length + part.length + 2 };
}

function telegramMessage(chatId, text, topic, previewUrl) {
  return {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    link_preview_options: previewUrl ? { url: previewUrl, prefer_large_media: true } : { is_disabled: true },
    ...(topic ? { message_thread_id: topic } : {})
  };
}

module.exports = { format, formatMessage, appendToDigest, telegramMessage };
