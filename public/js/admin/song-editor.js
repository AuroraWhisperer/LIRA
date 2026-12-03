import { showConfirmationDialog } from '../shared/confirmation-dialog.js';
import { trackUnsavedItem } from '../shared/unsaved-changes.js';

export function createSongEditor({ value, setValue, api, toast, onSaved }) {
  let savedForm = null;
  let formVersion = 0;
  let saving = false;
  // 上一次完整歌库的 ID；新保存、尚未出现在列表里的歌曲不会被当成已删除。
  let completeSongIds = null;
  const inputs = {
    id: 'songId', name: 'songName', artist: 'songArtist', categoryName: 'songCategory', tags: 'songTags',
    isEnabled: 'songIsEnabled', language: 'songLanguage', requestPrice: 'songRequestPrice', songClip: 'songClip',
    sourcePlatform: 'songSourcePlatform', note: 'songNote',
  };
  const formFields = Object.values(inputs);

  function readSongForm() {
    return JSON.stringify(formFields.map((id) => document.getElementById(id)?.value || ''));
  }

  const hasChanges = () => savedForm !== null && readSongForm() !== savedForm;

  async function confirmDiscard() {
    if (!hasChanges()) return true;
    return showConfirmationDialog({
      variant: 'caution',
      title: '放弃未保存的歌曲修改？',
      description: '当前表单中尚未保存的内容将会丢失。',
      confirmLabel: '放弃修改',
      cancelLabel: '继续编辑',
      initialFocus: 'cancel',
    });
  }

  function init() {
    savedForm = readSongForm();
    trackUnsavedItem(document.getElementById('songForm'), '歌库歌曲', hasChanges);
    renderSongEditMode();
    document.getElementById('songRequestPrice').addEventListener('input', () => {
      setValue('songPricePreset', '');
      updateSongPricePreview();
    });
    document.getElementById('songPricePreset').addEventListener('change', () => {
      const preset = value('songPricePreset');
      if (!preset) return;
      setValue('songRequestPrice', preset);
      updateSongPricePreview();
      document.getElementById('songRequestPrice').focus();
    });
    document.getElementById('songForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (saving) return;
      updateSongPricePreview();
      if (!document.getElementById('songRequestPrice').reportValidity()) return;
      const submittedForm = readSongForm();
      const submittedVersion = formVersion;
      const submitButton = document.querySelector('#songForm button[type="submit"]');
      saving = true;
      submitButton.disabled = true;
      try {
        const song = Object.fromEntries(Object.entries(inputs).map(([key, id]) => [key, value(id)]));
        song.id ||= undefined;
        song.categoryName ||= '默认';
        song.isEnabled = song.isEnabled === 'true';
        if (song.id) {
          const baseline = JSON.parse(savedForm);
          const current = JSON.parse(submittedForm);
          song.editedFields = Object.keys(inputs).filter((key, i) => key !== 'id' && current[i] !== baseline[i]);
        }
        const result = await api('/api/songs/save', song);
        if (submittedVersion === formVersion) {
          if (readSongForm() === submittedForm) {
            resetSongForm();
          } else {
            const savedValues = JSON.parse(submittedForm);
            savedValues[0] = String(result.data.id);
            setValue('songId', savedValues[0]);
            savedForm = JSON.stringify(savedValues);
            renderSongEditMode(savedValues[1]);
          }
        }
        toast('歌曲已保存到本地', { type: 'success' });
        await onSaved();
      } finally {
        saving = false;
        submitButton.disabled = false;
      }
    });

    document.getElementById('resetSongForm').addEventListener('click', async () => {
      if (await confirmDiscard()) resetSongForm();
    });
  }

  function updateSongPricePreview() {
    const input = document.getElementById('songRequestPrice');
    const length = input.value.length;
    const error = length > 1000 ? '点歌价格过长，请缩短后保存（上限 1000）。' : '';
    input.setCustomValidity(error);
    document.getElementById('songPriceLength').textContent = `${length} / 1000${error ? ' · 超出长度，请修正' : ''}`;
  }

  function resetSongForm() {
    formVersion += 1;
    setValue('songId', '');
    setValue('songName', '');
    setValue('songArtist', '');
    setValue('songCategory', '默认');
    setValue('songTags', '');
    setValue('songIsEnabled', 'true');
    setValue('songLanguage', '');
    setValue('songRequestPrice', '');
    setValue('songClip', '');
    setValue('songPricePreset', '');
    updateSongPricePreview();
    setValue('songSourcePlatform', '');
    setValue('songNote', '');
    savedForm = readSongForm();
    renderSongEditMode();
  }

  function renderSongEditMode(name = value('songName')) {
    const editing = Boolean(value('songId'));
    const heading = document.getElementById('songFormTitle');
    if (heading) {
      heading.hidden = !editing;
      heading.textContent = editing ? `正在编辑《${name}》` : '';
    }
    document.getElementById('resetSongForm').textContent = editing ? '取消编辑' : '清空表单';
  }

  async function edit(song) {
    if (String(song.id) === value('songId')) {
      document.getElementById('songName')?.focus();
      return;
    }
    if (!(await confirmDiscard())) {
      document.getElementById('songName')?.focus();
      return;
    }
    loadSong(song);
    document.getElementById('songName')?.focus();
  }

  function loadSong(song, preserveDraft = false) {
    const draft = preserveDraft ? JSON.parse(readSongForm()) : null;
    const baseline = preserveDraft ? JSON.parse(savedForm) : null;
    const nextValues = {
      songId: song.id,
      songName: song.name,
      songArtist: song.artist || '',
      songCategory: song.category_name || '默认',
      songTags: song.tags || '',
      songIsEnabled: song.is_enabled ? 'true' : 'false',
      songLanguage: song.language || '',
      songRequestPrice: song.request_price ?? '',
      songClip: song.song_clip ?? '',
      songSourcePlatform: song.source_platform || '',
      songNote: song.note || '',
    };
    formVersion += 1;
    // 只回填未修改字段，避免改写草稿输入并移动正在编辑的光标。
    formFields.forEach((id, index) => {
      if (!preserveDraft || draft[index] === baseline[index]) setValue(id, nextValues[id]);
    });
    savedForm = JSON.stringify(formFields.map((id) => String(nextValues[id] ?? '')));
    setValue('songPricePreset', '');
    updateSongPricePreview();
    renderSongEditMode();
  }

  function reconcileSongs(songs, { complete }) {
    const editingId = value('songId');
    if (editingId && !saving) {
      const current = songs.find(song => String(song.id) === editingId);
      if (current) loadSong(current, true);
    }
    if (complete) {
      const ids = new Set(songs.map((song) => String(song.id)));
      // 清空或替换歌库后，正在编辑的歌曲已不存在时回到添加状态。
      if (editingId && completeSongIds?.has(editingId) && !ids.has(editingId)) resetSongForm();
      completeSongIds = ids;
    }
  }

  function handleSongDeleted(id) {
    if (value('songId') === String(id)) resetSongForm();
  }

  return { init, edit, handleSongDeleted, reconcileSongs, reset: resetSongForm };
}
