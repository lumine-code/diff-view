let jsDiff;

function computeWordDiff(oldText, newText, timeoutMs, maxEditLength) {
  var addedWords = [];
  var removedWords = [];

  if (oldText || newText) {
    jsDiff ??= require("diff");
    const options = { maxEditLength, ...(timeoutMs > 0 && { timeout: timeoutMs }) };
    var wordDiff = jsDiff.diffWordsWithSpace(oldText || "", newText || "", options);

    // Long changed lines can cost much more than the line diff. Let the caller
    // retain its line highlights when the inline diff spends its budget.
    if (wordDiff == null) {
      return null;
    }

    // split into two lists: added + removed
    wordDiff.forEach((part) => {
      if (part.added) {
        part.changed = true;
        addedWords.push(part);
      } else if (part.removed) {
        part.changed = true;
        removedWords.push(part);
      } else {
        addedWords.push(part);
        removedWords.push(part);
      }
    });
  }

  return {
    addedWords,
    removedWords,
  };
}

// A renderer only needs offsets. Keeping the unchanged text out of worker
// replies also lets repeated pairs reuse their exact UTF-16 ranges.
function changedRanges(parts, ignoreWhitespace) {
  const ranges = [];
  let column = 0;
  for (const { value, changed } of parts) {
    if (!value) continue;
    const end = column + value.length;
    if (changed && (!ignoreWhitespace || /\S/.test(value))) ranges.push([column, end]);
    column = end;
  }
  return ranges;
}

function wordHighlightRanges(diff, ignoreWhitespace) {
  if (!diff) return null;
  return {
    removed: changedRanges(diff.removedWords, ignoreWhitespace),
    added: changedRanges(diff.addedWords, ignoreWhitespace),
  };
}

module.exports = { computeWordDiff, wordHighlightRanges };
