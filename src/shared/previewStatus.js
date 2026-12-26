import { t } from '../i18n/index.js';
import { setIcon } from '../icons/iconHelper.js';
import { showAlertDialog } from '../alertDialog.js';

// Each editor window owns its preview independently of transport and export.
const labels = {
  idle: 'preview.idle',
  loading: 'main.loadingModels',
  inferring: 'main.synthesizingShort',
  ready: 'preview.ready',
  'load-error': 'fragment.loadFailed',
  error: 'main.synthesisFailed',
};
let phase = 'idle';
let progress = null;

export function getPreviewStatus() {
  return phase;
}

export function setPreviewStatus(next, percent = null) {
  if (!Object.hasOwn(labels, next)) throw new Error(`Invalid preview phase: ${next}`);
  phase = next;
  const rounded = Number.isFinite(percent) ? Math.round(percent) : null;
  progress = next === 'inferring' && rounded > 0 && rounded < 100 ? rounded : null;
  refreshPreviewStatus();
}

export function refreshPreviewStatus() {
  const line = document.getElementById('preview-line');
  const status = document.getElementById('preview-status');
  if (!line || !status) return;
  const failed = phase === 'error' || phase === 'load-error';
  const label = t(labels[phase]);
  const text = phase === 'idle' || phase === 'loading' ? ''
    : progress === null ? label : t('main.synthesizingProgress', { progress });
  const display = document.getElementById('preview-status-text');
  if (line.dataset.phase !== phase) {
    line.dataset.phase = status.dataset.phase = phase;
    document.getElementById('preview-retry').hidden = !failed;
  }
  if (display.textContent !== text) {
    display.textContent = text;
    if (failed || phase === 'ready') setIcon(display, failed ? 'warning' : 'check', { size: 14 });
  }
  // Screen readers need the phase transition, not every percentage tick.
  const live = document.getElementById('preview-announcement');
  if (live.textContent !== label) live.textContent = label;
}

export function installPreviewStatus(retry) {
  const models = document.getElementById('preview-models');
  const retryButton = document.getElementById('preview-retry');
  const openModels = async () => {
    try {
      await window.electronAPI.resmgrOpen();
    } catch (err) {
      showAlertDialog(`${t('resourceManager.title')}: ${err.message}`);
    }
  };
  models.addEventListener('click', openModels);
  retryButton.addEventListener('click', retry);
  document.addEventListener('localeChanged', refreshPreviewStatus);
  refreshPreviewStatus();
  return () => {
    models.removeEventListener('click', openModels);
    retryButton.removeEventListener('click', retry);
    document.removeEventListener('localeChanged', refreshPreviewStatus);
  };
}
