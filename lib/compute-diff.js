function computeDiff(oldText, newText, isWhitespaceIgnored, timeoutMs, maxEditLength) {
  const diffChunks = _computeDiffChunks(
    oldText,
    newText,
    isWhitespaceIgnored,
    timeoutMs,
    true,
    maxEditLength,
  );
  if (diffChunks == null) {
    return null;
  }
  var offsets = _computeOffsets(diffChunks);

  return {
    oldLineOffsets: offsets.oldLineOffsets,
    newLineOffsets: offsets.newLineOffsets,
    chunks: _orderDiffChunks(diffChunks),
  };
}

function normalizeLineEndings(text) {
  const normalized = text.replace(/\r\n?/g, "\n");
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 10) end--;
  return normalized.slice(0, end) + "\n";
}

function normalizeText(text, trim) {
  const normalized = normalizeLineEndings(text);
  return trim === true || trim === "true"
    ? normalized
        .split("\n")
        .map((line) => line.trim())
        .join("\n")
    : normalized;
}

// A quick result is final only if none of its changed lines has a
// potential match on the opposite side. Repeated or moved lines need Git.
function unambiguous(result, left, right) {
  if (!result.chunks.length) return true;
  const a = left.split("\n");
  const b = right.split("\n");
  const oldLines = new Set(a);
  const newLines = new Set(b);
  for (const chunk of result.chunks) {
    for (let i = chunk.oldLineStart; i < chunk.oldLineEnd; i++)
      if (newLines.has(a[i])) return false;
    for (let i = chunk.newLineStart; i < chunk.newLineEnd; i++)
      if (oldLines.has(b[i])) return false;
  }
  return true;
}

// Drop lines that cannot match anywhere on the other side. If the remaining
// sequences are identical, every occurrence must match (even repeated braces
// and blank lines). A different count or order leaves the choice to Git.
function orderedChunks(left, right) {
  if (left === right) return [];
  const a = left.split("\n");
  const b = right.split("\n");
  // normalizeText supplies one terminator. Keep real empty rows.
  a.pop();
  b.pop();
  const leftLines = new Set(a);
  const rightLines = new Set(b);
  const chunks = [];
  let oldLineStart = 0;
  let newLineStart = 0;
  for (;;) {
    let oldLineEnd = oldLineStart;
    let newLineEnd = newLineStart;
    while (oldLineEnd < a.length && !rightLines.has(a[oldLineEnd])) oldLineEnd++;
    while (newLineEnd < b.length && !leftLines.has(b[newLineEnd])) newLineEnd++;
    if (a[oldLineEnd] !== b[newLineEnd]) return null;
    if (oldLineStart !== oldLineEnd || newLineStart !== newLineEnd) {
      chunks.push({ oldLineStart, oldLineEnd, newLineStart, newLineEnd });
    }
    if (oldLineEnd === a.length) return oldLineStart ? chunks : null;
    oldLineStart = oldLineEnd + 1;
    newLineStart = newLineEnd + 1;
  }
}

function missingGit(error) {
  return (error.gitCode ?? error.code) === "ERR_GIT_EXECUTABLE_NOT_FOUND";
}

async function compareNormalized(left, right, { repository, reverse, signal, timeoutMs } = {}) {
  const hunks = await lumine.repositories.compareText(
    reverse ? right : left,
    reverse ? left : right,
    { repository, signal, timeoutMs },
  );
  const chunks = hunks.map(({ oldStart, oldLines, newStart, newLines }) => {
    // The core gutter API anchors empty new ranges to the preceding line.
    const before = oldStart - 1;
    const after = newLines ? newStart - 1 : newStart;
    const oldLineStart = reverse ? after : before;
    const newLineStart = reverse ? before : after;
    const oldCount = reverse ? newLines : oldLines;
    const newCount = reverse ? oldLines : newLines;
    const oldLineEnd = oldLineStart + oldCount;
    const newLineEnd = newLineStart + newCount;
    return { oldLineStart, oldLineEnd, newLineStart, newLineEnd };
  });
  return withOffsets(chunks);
}

function withOffsets(chunks) {
  const oldLineOffsets = {},
    newLineOffsets = {};
  for (const { oldLineStart, oldLineEnd, newLineStart, newLineEnd } of chunks) {
    const delta = newLineEnd - newLineStart - (oldLineEnd - oldLineStart);
    if (delta > 0) oldLineOffsets[oldLineEnd] = delta;
    if (delta < 0) newLineOffsets[newLineEnd] = -delta;
  }
  return { chunks, oldLineOffsets, newLineOffsets };
}

function _computeDiffChunks(
  oldText,
  newText,
  isWhitespaceIgnored,
  timeoutMs,
  normalize = true,
  maxEditLength,
) {
  var JsDiff = require("diff");

  // Normalize line endings before counting lines, then give both files exactly
  // one trailing newline. This keeps EOL style and trailing-newline state out of
  // the diff while preserving row mappings for files that use bare CRs.
  if (normalize) {
    oldText = normalizeLineEndings(oldText);
    newText = normalizeLineEndings(newText);
  }

  // No budget means no limit, matching how the setting documents zero.
  const options = { maxEditLength, ...(timeoutMs > 0 && { timeout: timeoutMs }) };

  var lineDiff;
  if (isWhitespaceIgnored === true || isWhitespaceIgnored === "true") {
    lineDiff = JsDiff.diffTrimmedLines(oldText, newText, options);
  } else {
    lineDiff = JsDiff.diffLines(oldText, newText, options);
  }

  // jsdiff returns undefined rather than a diff once the budget is spent.
  if (lineDiff == null) {
    return null;
  }

  var chunks = [];
  var nextOffset = 0;
  var offset = 0;

  lineDiff.forEach(function (part) {
    var added = part.added,
      removed = part.removed,
      value = part.value;
    var count = part.count; //value.split('\n').length - 1;
    if (!added && !removed) {
      offset = nextOffset;
      nextOffset = 0;
    } else if (added) {
      nextOffset += count;
    } else {
      nextOffset -= count;
    }
    chunks.push({
      added: added,
      removed: removed,
      value: value,
      count: count,
      offset: offset,
    });
    offset = 0;
  });

  return chunks;
}

function _computeOffsets(diffChunks) {
  var newLineOffsets = {};
  var oldLineOffsets = {};
  var oldLineCount = 0;
  var newLineCount = 0;
  for (var _i = 0, diffChunks_1 = diffChunks; _i < diffChunks_1.length; _i++) {
    var chunk = diffChunks_1[_i];
    var added = chunk.added,
      removed = chunk.removed,
      offset = chunk.offset,
      count = chunk.count;
    if (added) {
      newLineCount += count;
    } else if (removed) {
      oldLineCount += count;
    } else {
      if (offset < 0) {
        // Non zero offset implies this block is neither a removal or an addition,
        // and is thus equal in both versions of the document.
        // Sign of offset indicates which version of document requires the offset
        // (negative -> old version, positive -> new version).
        // Magnitude of offset indicates the number of lines of offset required for respective version.
        newLineOffsets[newLineCount] = offset * -1;
      } else if (offset > 0) {
        oldLineOffsets[oldLineCount] = offset;
      }
      newLineCount += count;
      oldLineCount += count;
    }
  }

  return {
    oldLineOffsets: oldLineOffsets,
    newLineOffsets: newLineOffsets,
  };
}

/*
 * puts the chunks into order so nextDiff and prevDiff are in order
 */
function _orderDiffChunks(chunks) {
  var oldLineNumber = 0;
  var newLineNumber = 0;
  var prevChunk = null;
  // mapping of chunks between the two panes
  var diffChunks = [];

  for (var c of chunks) {
    var diffChunk;
    if (c && c.added) {
      if (prevChunk && prevChunk.removed) {
        diffChunk = {
          newLineStart: newLineNumber,
          newLineEnd: newLineNumber + c.count,
          oldLineStart: oldLineNumber - prevChunk.count,
          oldLineEnd: oldLineNumber,
        };
        diffChunks.push(diffChunk);
        prevChunk = null;
      } else {
        prevChunk = c;
      }

      newLineNumber += c.count;
    } else if (c.removed) {
      if (prevChunk && prevChunk.added) {
        diffChunk = {
          newLineStart: newLineNumber - prevChunk.count,
          newLineEnd: newLineNumber,
          oldLineStart: oldLineNumber,
          oldLineEnd: oldLineNumber + c.count,
        };
        diffChunks.push(diffChunk);
        prevChunk = null;
      } else {
        prevChunk = c;
      }

      oldLineNumber += c.count;
    } else {
      if (prevChunk && prevChunk.added) {
        diffChunk = {
          newLineStart: newLineNumber - prevChunk.count,
          newLineEnd: newLineNumber,
          oldLineStart: oldLineNumber,
          oldLineEnd: oldLineNumber,
        };
        diffChunks.push(diffChunk);
      } else if (prevChunk && prevChunk.removed) {
        diffChunk = {
          newLineStart: newLineNumber,
          newLineEnd: newLineNumber,
          oldLineStart: oldLineNumber - prevChunk.count,
          oldLineEnd: oldLineNumber,
        };
        diffChunks.push(diffChunk);
      }

      prevChunk = null;
      oldLineNumber += c.count;
      newLineNumber += c.count;
    }
  }

  // add the prevChunk if the loop finished
  if (prevChunk && prevChunk.added) {
    diffChunk = {
      newLineStart: newLineNumber - prevChunk.count,
      newLineEnd: newLineNumber,
      oldLineStart: oldLineNumber,
      oldLineEnd: oldLineNumber,
    };
    diffChunks.push(diffChunk);
  } else if (prevChunk && prevChunk.removed) {
    diffChunk = {
      newLineStart: newLineNumber,
      newLineEnd: newLineNumber,
      oldLineStart: oldLineNumber - prevChunk.count,
      oldLineEnd: oldLineNumber,
    };
    diffChunks.push(diffChunk);
  }

  return diffChunks;
}

module.exports = {
  normalizeText,
  orderedChunks,
  withOffsets,
  unambiguous,
  compareNormalized,
  missingGit,
  computeNormalizedDiff(oldText, newText, timeoutMs, maxEditLength) {
    const chunks = _computeDiffChunks(oldText, newText, false, timeoutMs, false, maxEditLength);
    if (!chunks) return null;
    return { ..._computeOffsets(chunks), chunks: _orderDiffChunks(chunks) };
  },
  computeDiff: computeDiff,
  _computeDiffChunks: _computeDiffChunks,
  _computeOffsets: _computeOffsets,
  _orderDiffChunks: _orderDiffChunks,
};
