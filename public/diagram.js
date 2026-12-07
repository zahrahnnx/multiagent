/**
 * Hand-built SVG diagrams for Pull Requests.
 *
 * Two renderers:
 *   renderFlow(flow)  - the PR lifecycle flowchart, colour-coded by stage
 *   renderGraph(graph) - the relationship graph (branches, commits, files,
 *                        reviews, checks) laid out in columns
 *
 * No charting library is used, so there is nothing to download, nothing to keep
 * up to date, and no relaxation of the page's security policy. Both diagrams are
 * interactive: clicking a box shows a plain-English explanation underneath.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(name, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) node.setAttribute(key, String(value));
  }
  if (text !== null) node.textContent = text;
  return node;
}

/** Colours for each flowchart stage state. */
const FLOW_STYLE = {
  done:    { fill: '#f0fdf4', stroke: '#86efac', text: '#15803d', icon: '✓' },
  current: { fill: '#fff8eb', stroke: '#fcd34d', text: '#b45309', icon: '●' },
  blocked: { fill: '#fef2f2', stroke: '#fca5a5', text: '#b91c1c', icon: '✕' },
  pending: { fill: '#f8f9fa', stroke: '#d8dde2', text: '#6b7280', icon: '○' },
  skipped: { fill: '#f8f9fa', stroke: '#e3e6ea', text: '#9ca3af', icon: '–' },
};

/** Colours for graph node types. */
const GRAPH_TONE = {
  base:     { fill: '#eef2ff', stroke: '#a5b4fc', text: '#3730a3' },
  head:     { fill: '#ecfeff', stroke: '#67e8f9', text: '#155e75' },
  open:     { fill: '#fff8eb', stroke: '#fcd34d', text: '#b45309' },
  merged:   { fill: '#f5f3ff', stroke: '#c4b5fd', text: '#6d28d9' },
  closed:   { fill: '#fef2f2', stroke: '#fca5a5', text: '#b91c1c' },
  commit:   { fill: '#ffffff', stroke: '#d8dde2', text: '#374151' },
  files:    { fill: '#f8fafc', stroke: '#cbd5e1', text: '#334155' },
  approved: { fill: '#f0fdf4', stroke: '#86efac', text: '#15803d' },
  rejected: { fill: '#fef2f2', stroke: '#fca5a5', text: '#b91c1c' },
  neutral:  { fill: '#f8f9fa', stroke: '#d8dde2', text: '#6b7280' },
  note:     { fill: '#fbfcfd', stroke: '#e3e6ea', text: '#9ca3af' },
};

/** Break a label into lines that fit a given pixel width. */
function wrap(text, maxChars) {
  const out = [];
  for (const paragraph of String(text ?? '').split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (!line) { line = word; continue; }
      if ((line + ' ' + word).length <= maxChars) line += ' ' + word;
      else { out.push(line); line = word; }
    }
    out.push(line);
  }
  return out.filter((l) => l !== '').slice(0, 3);
}

function addArrowMarker(svg, id, color) {
  let defs = svg.querySelector('defs');
  if (!defs) { defs = el('defs'); svg.appendChild(defs); }
  const marker = el('marker', {
    id, viewBox: '0 0 10 10', refX: 9, refY: 5,
    markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
  });
  marker.appendChild(el('path', { d: 'M 0 1 L 9 5 L 0 9 z', fill: color }));
  defs.appendChild(marker);
}

/**
 * ---------------------------------------------------------------------------
 * PR FLOW - vertical lifecycle flowchart
 * ---------------------------------------------------------------------------
 */
export function renderFlow(flow, { onSelect } = {}) {
  const steps = flow?.steps ?? [];
  const BOX_W = 300;
  const BOX_H = 62;
  const GAP = 34;
  const PAD = 18;
  const width = BOX_W + PAD * 2;
  const height = PAD * 2 + steps.length * BOX_H + Math.max(0, steps.length - 1) * GAP;

  const svg = el('svg', {
    viewBox: `0 0 ${width} ${height}`,
    width, height,
    role: 'img',
    'aria-label': 'Pull request lifecycle flowchart',
  });

  addArrowMarker(svg, 'flow-arrow', '#9aa3ab');

  steps.forEach((step, index) => {
    const style = FLOW_STYLE[step.status] ?? FLOW_STYLE.pending;
    const y = PAD + index * (BOX_H + GAP);

    // Connector from the previous box.
    if (index > 0) {
      const prevBottom = y - GAP;
      svg.appendChild(el('line', {
        x1: PAD + BOX_W / 2, y1: prevBottom,
        x2: PAD + BOX_W / 2, y2: y - 7,
        stroke: '#9aa3ab', 'stroke-width': 1.6,
        'marker-end': 'url(#flow-arrow)',
      }));
    }

    const group = el('g', { class: 'node-box', tabindex: '0', role: 'button' });

    group.appendChild(el('rect', {
      x: PAD, y, width: BOX_W, height: BOX_H, rx: 9,
      fill: style.fill, stroke: style.stroke, 'stroke-width': 1.6,
    }));

    // Status icon on the left.
    group.appendChild(el('circle', {
      cx: PAD + 22, cy: y + BOX_H / 2, r: 11,
      fill: '#fff', stroke: style.stroke, 'stroke-width': 1.4,
    }));
    group.appendChild(el('text', {
      x: PAD + 22, y: y + BOX_H / 2 + 4.5,
      'text-anchor': 'middle', 'font-size': 12, 'font-weight': 700, fill: style.text,
    }, style.icon));

    // Step label, wrapped.
    const lines = wrap(step.label, 30);
    const startY = y + BOX_H / 2 - ((lines.length - 1) * 7) + 4;
    lines.forEach((line, lineIndex) => {
      group.appendChild(el('text', {
        x: PAD + 44, y: startY + lineIndex * 15,
        'font-size': 12.5, 'font-weight': lineIndex === 0 ? 600 : 400, fill: style.text,
      }, line));
    });

    // The status word, right-aligned.
    group.appendChild(el('text', {
      x: PAD + BOX_W - 11, y: y + 16,
      'text-anchor': 'end', 'font-size': 9.5, 'font-weight': 700,
      fill: style.text, opacity: .75,
      style: 'text-transform:uppercase;letter-spacing:.06em',
    }, step.status));

    const title = el('title');
    title.textContent = `${step.label.replace(/\n/g, ' ')} - ${step.detail ?? ''}`;
    group.appendChild(title);

    const select = () => onSelect?.({
      title: step.label.replace(/\n/g, ' '),
      status: step.status,
      detail: step.detail,
    });
    group.addEventListener('click', select);
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(); }
    });

    svg.appendChild(group);
  });

  return svg;
}

/**
 * ---------------------------------------------------------------------------
 * PR GRAPH - column layout by node type, with labelled edges
 * ---------------------------------------------------------------------------
 */
export function renderGraph(graph, { onSelect } = {}) {
  const nodes = graph?.nodes ?? [];
  const edges = graph?.edges ?? [];

  // Assign each node type to a column, left to right.
  const COLUMN_OF = {
    branch: 0,
    commit: 1,
    pr: 2,
    files: 3,
    review: 3,
    checks: 3,
    note: 1,
  };

  const BOX_W = 186;
  const BOX_H = 50;
  const COL_GAP = 92;
  const ROW_GAP = 18;
  const PAD = 20;

  // Group nodes into their columns.
  const columns = new Map();
  for (const node of nodes) {
    // Keep PR node in its own column; split the right column so reviews,
    // files and checks do not overlap.
    let col = COLUMN_OF[node.type] ?? 2;
    if (node.type === 'review') col = 4;
    if (node.type === 'checks') col = 4;
    const list = columns.get(col) ?? [];
    list.push(node);
    columns.set(col, list);
  }

  const columnIndexes = [...columns.keys()].sort((a, b) => a - b);
  const tallest = Math.max(1, ...columnIndexes.map((c) => columns.get(c).length));

  const width = PAD * 2 + columnIndexes.length * BOX_W + (columnIndexes.length - 1) * COL_GAP;
  const height = PAD * 2 + tallest * BOX_H + (tallest - 1) * ROW_GAP;

  // Work out each node's position.
  const position = new Map();
  columnIndexes.forEach((col, colOrder) => {
    const list = columns.get(col);
    const colHeight = list.length * BOX_H + (list.length - 1) * ROW_GAP;
    const offsetY = PAD + (height - PAD * 2 - colHeight) / 2;
    list.forEach((node, rowOrder) => {
      position.set(node.id, {
        x: PAD + colOrder * (BOX_W + COL_GAP),
        y: offsetY + rowOrder * (BOX_H + ROW_GAP),
      });
    });
  });

  const svg = el('svg', {
    viewBox: `0 0 ${width} ${height}`,
    width, height,
    role: 'img',
    'aria-label': 'Pull request relationship graph',
  });

  const EDGE_COLOR = {
    branch: '#a5b4fc', commit: '#cbd5e1', flow: '#9aa3ab',
    merge: '#c4b5fd', files: '#cbd5e1', review: '#86efac', check: '#fcd34d',
  };
  for (const [kind, color] of Object.entries(EDGE_COLOR)) {
    addArrowMarker(svg, `graph-arrow-${kind}`, color);
  }

  // Draw edges first so boxes sit on top of them.
  for (const edge of edges) {
    const from = position.get(edge.from);
    const to = position.get(edge.to);
    if (!from || !to) continue;

    const color = EDGE_COLOR[edge.kind] ?? '#9aa3ab';
    // Leave/enter from the box edges.
    const goingRight = to.x >= from.x;
    const x1 = goingRight ? from.x + BOX_W : from.x;
    const y1 = from.y + BOX_H / 2;
    const x2 = goingRight ? to.x - 7 : to.x + BOX_W + 7;
    const y2 = to.y + BOX_H / 2;

    // A gentle curve reads better than a straight line when rows differ.
    const midX = (x1 + x2) / 2;
    const path = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;

    svg.appendChild(el('path', {
      d: path, fill: 'none', stroke: color, 'stroke-width': 1.7,
      'marker-end': `url(#graph-arrow-${edge.kind ?? 'flow'})`,
      'stroke-dasharray': edge.kind === 'merge' ? '5 4' : null,
    }));

    // When both nodes sit in the same column the curve's midpoint falls on top
    // of the boxes, so a label there would be unreadable. The arrow alone is
    // clear enough in that case.
    const sameColumn = Math.abs(to.x - from.x) < BOX_W;
    if (edge.label && !sameColumn) {
      const labelY = (y1 + y2) / 2 - 5;
      const text = el('text', {
        x: midX, y: labelY, 'text-anchor': 'middle',
        'font-size': 9.5, fill: '#8a9199',
      }, edge.label);
      // A small white plate keeps the label readable over the line.
      const plate = el('rect', {
        x: midX - edge.label.length * 2.7 - 3, y: labelY - 8,
        width: edge.label.length * 5.4 + 6, height: 12,
        fill: '#f6f7f9', rx: 3,
      });
      svg.appendChild(plate);
      svg.appendChild(text);
    }
  }

  // Draw nodes.
  for (const node of nodes) {
    const pos = position.get(node.id);
    if (!pos) continue;
    const tone = GRAPH_TONE[node.tone] ?? GRAPH_TONE.neutral;

    const group = el('g', { class: 'node-box', tabindex: '0', role: 'button' });

    group.appendChild(el('rect', {
      x: pos.x, y: pos.y, width: BOX_W, height: BOX_H, rx: 8,
      fill: tone.fill, stroke: tone.stroke, 'stroke-width': 1.6,
    }));

    // Type badge.
    group.appendChild(el('text', {
      x: pos.x + 10, y: pos.y + 14,
      'font-size': 8.5, 'font-weight': 700, fill: tone.text, opacity: .6,
      style: 'text-transform:uppercase;letter-spacing:.07em',
    }, node.type));

    // Main label.
    group.appendChild(el('text', {
      x: pos.x + 10, y: pos.y + 29,
      'font-size': 12.5, 'font-weight': 650, fill: tone.text,
    }, truncate(node.label, 24)));

    // Secondary label.
    if (node.sublabel) {
      group.appendChild(el('text', {
        x: pos.x + 10, y: pos.y + 42,
        'font-size': 10, fill: tone.text, opacity: .78,
      }, truncate(node.sublabel, 30)));
    }

    const title = el('title');
    title.textContent = `${node.type}: ${node.label}${node.sublabel ? ` - ${node.sublabel}` : ''}`;
    group.appendChild(title);

    const select = () => onSelect?.({
      title: `${node.type}: ${node.label}`,
      detail: node.sublabel ?? '',
      status: node.tone,
    });
    group.addEventListener('click', select);
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(); }
    });

    svg.appendChild(group);
  }

  return svg;
}

function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Legend markup used under both diagrams. */
export function flowLegend() {
  return `
    <div class="legend">
      <span><i style="background:#f0fdf4;border-color:#86efac"></i> done</span>
      <span><i style="background:#fff8eb;border-color:#fcd34d"></i> in progress / next</span>
      <span><i style="background:#fef2f2;border-color:#fca5a5"></i> blocked</span>
      <span><i style="background:#f8f9fa;border-color:#d8dde2"></i> not started</span>
      <span><i style="background:#f8f9fa;border-color:#e3e6ea"></i> not applicable</span>
    </div>`;
}

export function graphLegend() {
  return `
    <div class="legend">
      <span><i style="background:#eef2ff;border-color:#a5b4fc"></i> target branch</span>
      <span><i style="background:#ecfeff;border-color:#67e8f9"></i> source branch</span>
      <span><i style="background:#fff8eb;border-color:#fcd34d"></i> the pull request</span>
      <span><i style="background:#ffffff;border-color:#d8dde2"></i> commits</span>
      <span><i style="background:#f8fafc;border-color:#cbd5e1"></i> changed files</span>
      <span><i style="background:#f0fdf4;border-color:#86efac"></i> approved</span>
      <span><i style="background:#fef2f2;border-color:#fca5a5"></i> changes requested / failing</span>
    </div>`;
}
