const TELEGRAM_TEXT_LIMIT = 4096;
const DIGEST_TEXT_LIMIT = 4000;
const GITHUB = 'https://github.com';
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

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

  let detail = item?.body;
  let eventUrl = itemUrl;
  if (event === 'issue_comment') {
    detail = p.comment?.body;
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
  }

  const time = new Date().toLocaleString('uk-UA', {timeZone:'Europe/Kyiv',hour:'2-digit',minute:'2-digit',day:'2-digit',month:'2-digit'});
  const timestamp = `🕐 ${time} (Kyiv)`;
  const eventLabel = 'Open on GitHub';
  const eventPrefix = '🔗 ';
  const showEventLink = eventUrl && eventUrl !== repoUrl && (!itemLabel || eventUrl !== itemUrl);
  const footerLength = 2 + timestamp.length + (showEventLink ? eventPrefix.length + eventLabel.length + 1 : 0);
  const detailPrefix = '📖 ';
  const excerpt = clip(clean(detail), Math.min(1500, TELEGRAM_TEXT_LIMIT - length - footerLength - detailPrefix.length - 2));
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
