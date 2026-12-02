import { findLyricLineIndex, getLyricDisplayCues } from '../shared/lyric-line-index.js';

const NO_LINES = [];
const onset = line => line.startMs;

function withSungEnd(line) {
  return { ...line, sungEndMs: getLyricDisplayCues([line])[0].sungEndMs };
}

function sameTrack(a, b) {
  if (!a || !b || a.trackTitle !== b.trackTitle) return false;
  const left = a.artists || [];
  const right = b.artists || [];
  return left.length === right.length && left.every((artist, i) => artist === right[i]);
}

function olderSample(next, previous) {
  if (!Number.isFinite(previous?.generation) || !Number.isFinite(previous?.sequence)) return false;
  return !Number.isFinite(next.generation) || !Number.isFinite(next.sequence)
    || next.generation < previous.generation
    || (next.generation === previous.generation && next.sequence <= previous.sequence);
}

// A seek can advance the clock generation without replacing the timeline.
export class FloatingLyricPlayback {
  constructor() {
    this.state = null;
    this.timeline = null;
    this.lines = NO_LINES;
    this.overrides = new WeakMap();
    this.sample = null;
    this.lastIndex = -1;
    this.awaitingState = false;
  }

  acceptsTimelineGeneration(update) {
    const latest = Math.max(this.state?.timelineGeneration ?? -1, this.timeline?.timelineGeneration ?? -1);
    return latest < 0 || (Number.isSafeInteger(update.timelineGeneration) && update.timelineGeneration >= latest);
  }

  setState(state) {
    if (!state || olderSample(state, this.state) || !this.acceptsTimelineGeneration(state)) return false;
    if (!sameTrack(state, this.state) || state.timelineGeneration !== this.state?.timelineGeneration) {
      if (this.timeline && (state.timelineGeneration !== this.timeline.timelineGeneration ||
          (sameTrack(this.state, this.timeline) && !sameTrack(state, this.timeline)))) {
        this.timeline = null;
      }
      this.sample = null;
      this.lastIndex = -1;
      this.overrides = new WeakMap();
    }
    this.awaitingState = false;
    this.state = state;
    this.readSample();
    return true;
  }

  setTimeline(timeline) {
    if (!timeline || !this.acceptsTimelineGeneration(timeline)) return;
    const tagged = Number.isSafeInteger(timeline.timelineGeneration);
    if (tagged && timeline.timelineGeneration === this.timeline?.timelineGeneration) return;
    const previousMatched = sameTrack(this.timeline, this.state);
    this.awaitingState = tagged ? timeline.timelineGeneration !== this.state?.timelineGeneration
      : (this.awaitingState || previousMatched) && !sameTrack(timeline, this.state);
    this.timeline = timeline;
    this.overrides = new WeakMap();
    this.sample = null;
    this.lastIndex = -1;
    // An older publisher has no pairing stamp. Show its new rows without copying the previous live words.
    if (!tagged && previousMatched && sameTrack(timeline, this.state)) {
      this.lines = timeline.status === 'ready' ? timeline.lines : NO_LINES;
      return;
    }
    this.readSample();
  }

  readSample() {
    const state = this.state;
    this.lines = this.timeline?.status === 'ready' && sameTrack(this.timeline, state)
      ? this.timeline.lines : NO_LINES;
    if (!state?.lineText || state.status !== 'ready' || this.awaitingState) {
      this.sample = null;
      if (state?.status !== 'ready') this.lastIndex = -1;
      return;
    }
    const previous = this.sample;
    const words = state.words || NO_LINES;
    const timing = JSON.stringify(words);
    const firstWord = words[0]?.startMs;
    const sameLine = previous?.line.text === state.lineText
      && (previous.firstWord == null || firstWord == null || previous.firstWord === firstWord);
    const index = findLyricLineIndex(this.lines, state.currentMs, onset);
    const source = this.covers(state.currentMs) ? this.lines[index] : null;
    const matched = source?.text === state.lineText;
    if (matched) this.lastIndex = index;
    else this.lastIndex = Math.max(index + 1, sameLine ? this.lastIndex : this.lastIndex + 1);
    const line = sameLine && previous.timing === timing && previous.line.translation === state.translation
      ? previous.line : withSungEnd({
        text: state.lineText, translation: state.translation, words,
        startMs: firstWord ?? (sameLine ? previous.line.startMs : state.currentMs),
      });
    this.sample = { line, firstWord, timing, matched, interval: index, index: this.lastIndex };
    if (matched) {
      const current = this.overrides.get(source) || source;
      const sampledWords = current.words?.length > words.length ? current.words : line.words;
      const timedWords = source.words?.length >= sampledWords.length ? source.words : sampledWords;
      const translation = source.translation || state.translation || current.translation;
      if (timedWords !== current.words || translation !== current.translation) {
        this.overrides.set(source, withSungEnd({ ...source, translation, words: timedWords }));
      }
    }
  }

  covers(ms) {
    return !Number.isFinite(this.timeline?.truncatedAtMs) || ms < this.timeline.truncatedAtMs;
  }

  frame(ms) {
    if (this.awaitingState || this.state?.status !== 'ready') return null;
    const lines = this.lines;
    const sample = this.sample;
    const index = findLyricLineIndex(lines, ms, onset);
    // A bounded preload is a prefix. Never carry its last row across the cutoff
    // while waiting for a current-line sample from the rest of the song.
    if (!lines.length || !this.covers(ms) || (sample && !sample.matched && sample.interval === index
      && ms >= sample.line.startMs)) {
      if (!sample || (lines.length && !this.covers(ms) && this.covers(this.state.currentMs))) return null;
      const line = sample.line;
      if (line.sungEndMs !== null && ms > line.sungEndMs) return null;
      return { first: line, index: sample.index, active: ms >= line.startMs };
    }
    // Both lanes are readable through an intro or breath. A completed phrase
    // makes room for the following preview without moving its companion.
    let first = Math.max(0, index);
    const end = index < 0 ? null
      : this.overrides.get(lines[index])?.sungEndMs ?? getLyricDisplayCues(lines)[index].sungEndMs;
    if (end !== null && ms > end) first++;
    if (first >= lines.length) return null;
    const line = this.overrides.get(lines[first]) || lines[first];
    return { first: line, index: first, active: first === index, next: lines[first + 1] };
  }
}
