import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import clsx from 'clsx';
import { Check, Film, FolderOpen, ImageOff, Loader2, X } from 'lucide-react';
import LibraryModalFrame from './LibraryModalFrame';
import Dropdown, { type OptionItem } from '../ui/Dropdown';
import Switch from '../ui/Switch';
import Text from '../ui/Text';
import { TextVariants } from '../../types/typography';
import { FILENAME_VARIABLES, isUniqueFilenameTemplate, Status } from '../../types/export';
import { Invokes } from '../../types/invokes';
import type { ImportSettings } from '../../types/settings';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useUIStore } from '../../store/useUIStore';
import { useLibraryStore } from '../../store/useLibraryStore';
import { formatBytes } from '../../utils/formatBytes';
import { pickImportFiles } from '../../hooks/useFileOperations';
import { formatImportSummary, type ImportSummary } from '../../hooks/useTauriListeners';
import { useProcessStore } from '../../store/useProcessStore';
import { ProgressBar } from '../panel/library/JobsMenu';

interface ImportSource {
  path: string;
  name: string;
}

interface ImportCandidate {
  path: string;
  name: string;
  size: number;
  capturedAt: number;
  isRaw: boolean;
  isVideo: boolean;
  imported: boolean;
}

interface ImportSettingsModalProps {
  isOpen: boolean;
  onClose(): void;
  onStart(sourcePaths: string[], destinationFolder: string, settings: object): Promise<void>;
}

const DEFAULT_SETTINGS: ImportSettings = {
  destination: '',
  filenameTemplate: '{original_filename}',
  organizeByDate: false,
  dateFolderFormat: 'YYYY/MM-DD',
  deleteAfterImport: false,
  backupFolder: '',
  creator: '',
  copyright: '',
  ejectWhenDone: false,
};

const FILES_SOURCE = '__files__';
const PICK_FOLDER = '__pick_folder__';
const PICK_FILES = '__pick_files__';
const PREVIEW_CONCURRENCY = 4;
const SOURCE_POLL_MS = 3000;
const DATE_FOLDER_FORMATS = ['YYYYMMDD', 'YYYY-MM-DD', 'YYYY/MM-DD', 'YYYY/MM/DD', 'YYYY/YYYYMMDD'];

const importRequest = (settings: ImportSettings, ejectSource: string | null) => ({
  filenameTemplate: settings.filenameTemplate,
  organizeByDate: settings.organizeByDate,
  dateFolderFormat: settings.dateFolderFormat,
  deleteAfterImport: settings.deleteAfterImport,
  backupFolder: settings.backupFolder || null,
  creator: settings.creator,
  copyright: settings.copyright,
  ejectSource,
});

const inputClassName =
  'w-full bg-bg-primary border border-surface rounded-md p-2 text-sm text-text-primary focus:ring-accent focus:border-accent';

interface ImportTileProps {
  candidate: ImportCandidate;
  index: number;
  isChecked: boolean;
  preview: string | undefined;
  dateLabel: string;
  importedLabel: string;
  onToggle(index: number, extend: boolean): void;
  onVisible(path: string): void;
}

const ImportTile = memo(function ImportTile({
  candidate,
  index,
  isChecked,
  preview,
  dateLabel,
  importedLabel,
  onToggle,
  onVisible,
}: ImportTileProps) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onVisible(candidate.path);
          observer.disconnect();
        }
      },
      { rootMargin: '300px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [candidate.path, onVisible]);

  return (
    <button
      ref={ref}
      className={clsx(
        'flex flex-col rounded-md p-1.5 text-left transition-colors select-none',
        isChecked ? 'bg-card-active' : 'hover:bg-bg-primary',
        candidate.imported && !isChecked && 'opacity-50',
      )}
      onClick={(e: MouseEvent) => onToggle(index, e.shiftKey)}
    >
      <div className="relative aspect-[3/2] w-full rounded-sm bg-bg-primary overflow-hidden flex items-center justify-center text-text-secondary">
        {preview ? (
          <img alt="" className="w-full h-full object-contain" draggable={false} src={preview} />
        ) : candidate.isVideo ? (
          <Film size={20} />
        ) : preview === '' ? (
          <ImageOff size={20} />
        ) : (
          <Loader2 size={16} className="animate-spin opacity-50" />
        )}
        {candidate.imported && (
          <span className="absolute bottom-1 left-1 rounded-sm bg-black/60 px-1.5 py-0.5 text-[10px] text-white">
            {importedLabel}
          </span>
        )}
      </div>
      <div className="mt-1.5 flex items-center gap-2 min-w-0">
        <div className="min-w-0 flex-1">
          <Text variant={TextVariants.small} className="block truncate">
            {dateLabel}
          </Text>
          <Text variant={TextVariants.label} color="primary" className="block truncate">
            {candidate.name}
          </Text>
        </div>
        <span
          className={clsx(
            'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border',
            isChecked ? 'bg-accent border-accent text-button-text' : 'border-text-secondary',
          )}
        >
          {isChecked && <Check size={12} strokeWidth={3} />}
        </span>
      </div>
    </button>
  );
});

function ImportDownloader({ onClose, onStart }: Omit<ImportSettingsModalProps, 'isOpen'>) {
  const { t, i18n } = useTranslation();
  const [settings, setSettings] = useState<ImportSettings>(() => {
    const saved = useSettingsStore.getState().appSettings?.importSettings;
    const destination =
      useUIStore.getState().importTargetFolder ||
      saved?.destination ||
      useLibraryStore.getState().currentFolderPath ||
      '';
    return { ...DEFAULT_SETTINGS, ...saved, destination };
  });
  const [sources, setSources] = useState<ImportSource[]>([]);
  const [folderSources, setFolderSources] = useState<string[]>([]);
  const [pickedFiles, setPickedFiles] = useState<string[]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [scanRound, setScanRound] = useState(0);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const isRunning = useProcessStore((s) => s.importState.status === Status.Importing);
  const [isStarting, setIsStarting] = useState(false);
  const isImporting = isRunning || isStarting;
  const importProgress = useProcessStore((s) => s.importState.progress);
  const importPath = useProcessStore((s) => s.importState.path);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [examplePath, setExamplePath] = useState('');
  const anchorRef = useRef<number | null>(null);
  const scannedRef = useRef<{ key: string; imported: Map<string, boolean> }>({ key: '', imported: new Map() });
  const drivesRef = useRef<string[]>([]);
  const requestedRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<string[]>([]);
  const activeRef = useRef(0);
  const filenameInputRef = useRef<HTMLInputElement>(null);

  const update = useCallback(
    <K extends keyof ImportSettings>(key: K, value: ImportSettings[K]) =>
      setSettings((current) => ({ ...current, [key]: value })),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const refresh = () =>
      invoke<ImportSource[]>(Invokes.ListImportSources).then((found) => {
        if (cancelled) return;
        const previous = drivesRef.current;
        drivesRef.current = found.map((drive) => drive.path);
        setSources(found);
        setSource((current) => {
          if (current === null) return found[0]?.path ?? null;
          if (previous.includes(current) && !drivesRef.current.includes(current)) return found[0]?.path ?? null;
          return current;
        });
      });
    void refresh();
    const timer = setInterval(refresh, SOURCE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!source) {
      setCandidates([]);
      return;
    }
    let cancelled = false;
    setIsScanning(true);
    queueRef.current.forEach((path) => requestedRef.current.delete(path));
    queueRef.current = [];
    const paths = source === FILES_SOURCE ? pickedFiles : [source];
    invoke<ImportCandidate[]>(Invokes.ScanImportSource, {
      paths,
      destination: settings.destination || null,
    })
      .then((found) => {
        if (cancelled) return;
        const key = paths.join('\n');
        const previous = scannedRef.current;
        scannedRef.current = { key, imported: new Map(found.map((candidate) => [candidate.path, candidate.imported])) };
        setCandidates(found);
        if (previous.key === key) {
          setChecked(
            (current) =>
              new Set(
                found
                  .filter((candidate) =>
                    previous.imported.get(candidate.path) === candidate.imported
                      ? current.has(candidate.path)
                      : !candidate.imported,
                  )
                  .map((candidate) => candidate.path),
              ),
          );
        } else {
          setChecked(new Set(found.filter((candidate) => !candidate.imported).map((candidate) => candidate.path)));
          anchorRef.current = null;
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('Failed to scan import source:', err);
          setCandidates([]);
        }
      })
      .finally(() => {
        if (!cancelled) setIsScanning(false);
      });
    return () => {
      cancelled = true;
    };
  }, [source, pickedFiles, settings.destination, scanRound]);

  const pumpPreviews = useCallback(() => {
    while (activeRef.current < PREVIEW_CONCURRENCY && queueRef.current.length > 0) {
      const path = queueRef.current.pop() as string;
      activeRef.current += 1;
      invoke<string | null>(Invokes.GetImportPreview, { path })
        .then((url) => setPreviews((current) => ({ ...current, [path]: url ?? '' })))
        .catch(() => setPreviews((current) => ({ ...current, [path]: '' })))
        .finally(() => {
          activeRef.current -= 1;
          pumpPreviews();
        });
    }
  }, []);

  const requestPreview = useCallback(
    (path: string) => {
      if (requestedRef.current.has(path)) return;
      requestedRef.current.add(path);
      queueRef.current.push(path);
      pumpPreviews();
    },
    [pumpPreviews],
  );

  const toggle = useCallback(
    (index: number, extend: boolean) => {
      setChecked((current) => {
        const next = new Set(current);
        const target = !current.has(candidates[index].path);
        const anchor = anchorRef.current;
        const [from, to] =
          extend && anchor !== null ? [Math.min(anchor, index), Math.max(anchor, index)] : [index, index];
        for (let i = from; i <= to; i++) {
          if (target) next.add(candidates[i].path);
          else next.delete(candidates[i].path);
        }
        return next;
      });
      anchorRef.current = index;
    },
    [candidates],
  );

  const handleSourceChange = async (value: string) => {
    if (value === PICK_FOLDER) {
      const folder = await open({ directory: true, multiple: false });
      if (typeof folder === 'string') {
        setFolderSources((current) => (current.includes(folder) ? current : [...current, folder]));
        setSource(folder);
      }
      return;
    }
    if (value === PICK_FILES) {
      const files = await pickImportFiles();
      if (files.length > 0) {
        setPickedFiles(files);
        setSource(FILES_SOURCE);
      }
      return;
    }
    setSource(value);
  };

  const chooseFolder = async (key: 'destination' | 'backupFolder') => {
    const folder = await open({ directory: true, multiple: false, defaultPath: settings[key] || undefined });
    if (typeof folder === 'string') update(key, folder);
  };

  const handleVariableClick = (variable: string) => {
    const input = filenameInputRef.current;
    if (!input) return;
    const start = input.selectionStart || 0;
    const end = input.selectionEnd || 0;
    update('filenameTemplate', input.value.substring(0, start) + variable + input.value.substring(end));
    setTimeout(() => {
      input.focus();
      input.setSelectionRange(start + variable.length, start + variable.length);
    }, 0);
  };

  const isDriveSource = sources.some((drive) => drive.path === source);
  const selected = useMemo(() => candidates.filter((candidate) => checked.has(candidate.path)), [candidates, checked]);
  const selectedBytes = useMemo(() => selected.reduce((sum, candidate) => sum + candidate.size, 0), [selected]);
  const exampleSource = selected[0] ?? candidates[0];
  const exampleTotal = Math.max(selected.length, 1);

  useEffect(() => {
    if (!exampleSource || !settings.destination) {
      setExamplePath('');
      return;
    }
    let cancelled = false;
    invoke<string>(Invokes.PreviewImportPath, {
      sourcePath: exampleSource.path,
      capturedAt: exampleSource.capturedAt,
      destinationFolder: settings.destination,
      settings: importRequest(settings, null),
      total: exampleTotal,
    })
      .then((path) => {
        if (!cancelled) setExamplePath(path);
      })
      .catch(() => {
        if (!cancelled) setExamplePath('');
      });
    return () => {
      cancelled = true;
    };
  }, [exampleSource, exampleTotal, settings]);

  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short', timeStyle: 'short' }),
    [i18n.language],
  );

  const sourceOptions: OptionItem<string>[] = [
    ...sources.map((drive) => ({
      label: drive.name ? `${drive.name} (${drive.path})` : drive.path,
      value: drive.path,
    })),
    ...folderSources.map((folder) => ({ label: folder, value: folder })),
    ...(pickedFiles.length > 0
      ? [{ label: t('modals.importSettings.pickedFiles', { number: pickedFiles.length }), value: FILES_SOURCE }]
      : []),
    { label: t('modals.importSettings.chooseFolder'), value: PICK_FOLDER, separator: true },
    { label: t('modals.importSettings.chooseFiles'), value: PICK_FILES },
  ];

  useEffect(() => {
    const unlisten = listen<ImportSummary>('import-complete', (event) => {
      setSummary(event.payload);
      setScanRound((round) => round + 1);
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, []);

  const handleStart = () => {
    const { appSettings, handleSettingsChange } = useSettingsStore.getState();
    if (appSettings) void handleSettingsChange({ ...appSettings, importSettings: settings });
    setIsStarting(true);
    setSummary(null);
    void onStart(
      selected.map((candidate) => candidate.path),
      settings.destination,
      importRequest(settings, settings.ejectWhenDone && isDriveSource ? source : null),
    ).finally(() => setIsStarting(false));
  };

  const emptyMessage = isScanning
    ? t('modals.importSettings.scanning')
    : source
      ? t('modals.importSettings.noFiles')
      : t('modals.importSettings.noSources');

  return (
    <div className="flex h-[calc(85vh-7rem)] flex-col">
      <div className={clsx('flex min-h-0 flex-1 gap-6', isImporting && 'pointer-events-none opacity-60')}>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-3">
            <Text variant={TextVariants.heading} className="shrink-0">
              {t('modals.importSettings.source')}
            </Text>
            <Dropdown
              className="flex-1"
              onChange={(value) => void handleSourceChange(value)}
              options={sourceOptions}
              placeholder={t('modals.importSettings.noSources')}
              value={source}
            />
          </div>
          <Text variant={TextVariants.small} className="mt-2">
            {t('modals.importSettings.summary', {
              total: candidates.length,
              selected: selected.length,
              size: formatBytes(selectedBytes, t, 1),
            })}
          </Text>

          <div className="mt-3 min-h-0 flex-1 overflow-y-auto custom-scrollbar rounded-md bg-bg-primary/40 p-2">
            {candidates.length === 0 || isScanning ? (
              <div className="flex h-full items-center justify-center gap-2 text-text-secondary">
                {isScanning && <Loader2 size={16} className="animate-spin" />}
                <Text variant={TextVariants.label}>{emptyMessage}</Text>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2">
                {candidates.map((candidate, index) => (
                  <ImportTile
                    key={candidate.path}
                    candidate={candidate}
                    dateLabel={dateFormatter.format(candidate.capturedAt)}
                    importedLabel={t('modals.importSettings.imported')}
                    index={index}
                    isChecked={checked.has(candidate.path)}
                    onToggle={toggle}
                    onVisible={requestPreview}
                    preview={previews[candidate.path]}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="mt-2 flex gap-2">
            <button
              className="px-2 py-1 rounded-md text-sm text-text-secondary hover:bg-card-active hover:text-text-primary transition-colors disabled:opacity-40"
              disabled={candidates.length === 0}
              onClick={() => setChecked(new Set(candidates.map((candidate) => candidate.path)))}
            >
              {t('modals.importSettings.checkAll')}
            </button>
            <button
              className="px-2 py-1 rounded-md text-sm text-text-secondary hover:bg-card-active hover:text-text-primary transition-colors disabled:opacity-40"
              disabled={checked.size === 0}
              onClick={() => setChecked(new Set())}
            >
              {t('modals.importSettings.uncheckAll')}
            </button>
            <button
              className="px-2 py-1 rounded-md text-sm text-text-secondary hover:bg-card-active hover:text-text-primary transition-colors disabled:opacity-40"
              disabled={!candidates.some((candidate) => !candidate.imported)}
              onClick={() =>
                setChecked(
                  new Set(candidates.filter((candidate) => !candidate.imported).map((candidate) => candidate.path)),
                )
              }
            >
              {t('modals.importSettings.checkNotImported')}
            </button>
          </div>
        </div>

        <div className="w-80 shrink-0 space-y-6 overflow-y-auto custom-scrollbar pr-1 text-sm">
          <div>
            <Text variant={TextVariants.heading} className="block mb-2">
              {t('modals.importSettings.location')}
            </Text>
            <button
              className="flex w-full items-center gap-2 rounded-md bg-bg-primary p-2 text-left hover:bg-card-active transition-colors"
              data-tooltip={settings.destination || undefined}
              onClick={() => void chooseFolder('destination')}
            >
              <FolderOpen size={16} className="shrink-0 text-text-secondary" />
              <Text
                variant={TextVariants.label}
                color={settings.destination ? 'primary' : 'secondary'}
                className="truncate"
              >
                {settings.destination || t('modals.importSettings.chooseDestination')}
              </Text>
            </button>
            {examplePath && (
              <Text variant={TextVariants.small} className="mt-2 break-all">
                {t('modals.importSettings.example', { path: examplePath })}
              </Text>
            )}
          </div>

          <div>
            <Text variant={TextVariants.heading} className="block mb-2">
              {t('modals.importSettings.fileNaming')}
            </Text>
            <input
              className={inputClassName}
              onChange={(e) => update('filenameTemplate', e.target.value)}
              ref={filenameInputRef}
              type="text"
              value={settings.filenameTemplate}
            />
            <div className="flex flex-wrap gap-2 mt-2">
              {FILENAME_VARIABLES.map((variable: string) => (
                <button
                  className="px-2 py-1 bg-surface text-text-secondary text-xs rounded-md hover:bg-card-active transition-colors"
                  key={variable}
                  onClick={() => handleVariableClick(variable)}
                >
                  {variable}
                </button>
              ))}
            </div>
            {selected.length > 1 && !isUniqueFilenameTemplate(settings.filenameTemplate) && (
              <Text variant={TextVariants.small} className="mt-2">
                {t('modals.importSettings.notUniqueWarning')}
              </Text>
            )}
          </div>

          <div>
            <Text variant={TextVariants.heading} className="block mb-2">
              {t('modals.importSettings.folderOrganization')}
            </Text>
            <Switch
              className="gap-3"
              label={t('modals.importSettings.organizeByDate')}
              checked={settings.organizeByDate}
              onChange={(value: boolean) => update('organizeByDate', value)}
            />
            {settings.organizeByDate && (
              <div className="mt-2">
                <Text variant={TextVariants.label} className="block mb-1">
                  {t('modals.importSettings.dateFormat')}
                </Text>
                <input
                  className={inputClassName}
                  onChange={(e) => update('dateFolderFormat', e.target.value)}
                  placeholder={t('modals.importSettings.dateFormatPlaceholder')}
                  type="text"
                  value={settings.dateFolderFormat}
                />
                <div className="flex flex-wrap gap-2 mt-2">
                  {DATE_FOLDER_FORMATS.map((format) => (
                    <button
                      className={clsx(
                        'px-2 py-1 text-xs rounded-md transition-colors',
                        settings.dateFolderFormat === format
                          ? 'bg-card-active text-text-primary'
                          : 'bg-surface text-text-secondary hover:bg-card-active',
                      )}
                      key={format}
                      onClick={() => update('dateFolderFormat', format)}
                    >
                      {format}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div>
            <Text variant={TextVariants.heading} className="block mb-2">
              {t('modals.importSettings.backup')}
            </Text>
            <div className="flex items-center gap-2">
              <button
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-bg-primary p-2 text-left hover:bg-card-active transition-colors"
                data-tooltip={settings.backupFolder || undefined}
                onClick={() => void chooseFolder('backupFolder')}
              >
                <FolderOpen size={16} className="shrink-0 text-text-secondary" />
                <Text
                  variant={TextVariants.label}
                  color={settings.backupFolder ? 'primary' : 'secondary'}
                  className="truncate"
                >
                  {settings.backupFolder || t('modals.importSettings.noBackup')}
                </Text>
              </button>
              {settings.backupFolder && (
                <button
                  className="p-2 rounded-md text-text-secondary hover:bg-card-active hover:text-text-primary transition-colors"
                  data-tooltip={t('modals.importSettings.removeBackup')}
                  onClick={() => update('backupFolder', '')}
                >
                  <X size={16} />
                </button>
              )}
            </div>
          </div>

          <div>
            <Text variant={TextVariants.heading} className="block mb-2">
              {t('modals.importSettings.metadata')}
            </Text>
            <Text variant={TextVariants.label} className="block mb-1">
              {t('modals.importSettings.creator')}
            </Text>
            <input
              className={inputClassName}
              onChange={(e) => update('creator', e.target.value)}
              type="text"
              value={settings.creator}
            />
            <Text variant={TextVariants.label} className="block mt-2 mb-1">
              {t('modals.importSettings.copyright')}
            </Text>
            <input
              className={inputClassName}
              onChange={(e) => update('copyright', e.target.value)}
              type="text"
              value={settings.copyright}
            />
          </div>

          <div>
            <Text variant={TextVariants.heading} className="block mb-2">
              {t('modals.importSettings.sourceFiles')}
            </Text>
            <Switch
              className="gap-3"
              checked={settings.deleteAfterImport}
              label={t('modals.importSettings.deleteAfterImport')}
              onChange={(value: boolean) => update('deleteAfterImport', value)}
            />
            {settings.deleteAfterImport && (
              <Text variant={TextVariants.small} className="mt-1">
                {t('modals.importSettings.deleteWarning')}
              </Text>
            )}
            {isDriveSource && (
              <Switch
                className="mt-3 gap-3"
                checked={settings.ejectWhenDone}
                label={t('modals.importSettings.ejectWhenDone')}
                onChange={(value: boolean) => update('ejectWhenDone', value)}
              />
            )}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3 mt-6 shrink-0">
        {isImporting ? (
          <>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Text variant={TextVariants.label} color="primary" className="truncate">
                {t('library.status.importing', {
                  current: importProgress?.current ?? 0,
                  total: importProgress?.total ?? 0,
                })}
                {importPath ? ` · ${importPath.split(/[\\/]/).pop()}` : ''}
              </Text>
              <ProgressBar
                fraction={importProgress?.total ? (importProgress.current ?? 0) / importProgress.total : 0}
              />
            </div>
            <button
              className="px-4 py-2 rounded-md text-text-secondary hover:bg-surface transition-colors"
              onClick={() => void invoke(Invokes.CancelImport)}
            >
              {t('modals.importSettings.cancel')}
            </button>
            <button
              className="px-4 py-2 rounded-md bg-surface text-text-primary hover:bg-card-active transition-colors"
              onClick={onClose}
            >
              {t('modals.importSettings.hide')}
            </button>
          </>
        ) : (
          <>
            <Text variant={TextVariants.label} color="primary" className="min-w-0 flex-1 truncate">
              {summary ? formatImportSummary(summary) : ''}
            </Text>
            <button
              className="px-4 py-2 rounded-md text-text-secondary hover:bg-surface transition-colors"
              onClick={onClose}
            >
              {summary ? t('modals.importSettings.close') : t('modals.importSettings.cancel')}
            </button>
            <button
              className="px-4 py-2 rounded-md bg-accent shadow-shiny text-button-text font-semibold hover:bg-accent-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              disabled={isScanning || selected.length === 0 || !settings.destination}
              onClick={handleStart}
            >
              {t('modals.importSettings.startImport')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export default function ImportSettingsModal({ isOpen, onClose, onStart }: ImportSettingsModalProps) {
  const { t } = useTranslation();
  return (
    <LibraryModalFrame
      isOpen={isOpen}
      onClose={onClose}
      title={t('modals.importSettings.title')}
      widthClassName="max-w-7xl"
    >
      <ImportDownloader onClose={onClose} onStart={onStart} />
    </LibraryModalFrame>
  );
}
