import {AlertCircle, FileText, Play} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Label,
  Radio,
  RadioGroup,
  Select,
  Spinner,
} from '../../../components/ui';
import {PROCESSING_LIMITS} from '../../../config/processingLimits';
import {sniffFileSignature} from '../../../services/file/fileValidation';
import {useTranslation} from '../../../services/localization/i18nService';
import type {FileValidationRule, ManagedFileItem} from '../../../types/file';
import type {PdfToolDefinition} from '../../../types/tool';
import {ErrorPanel} from '../components/ErrorPanel';
import {FileDropzone} from '../components/FileDropzone';
import {ProcessingPanel} from '../components/ProcessingPanel';
import {ResultPanel} from '../components/ResultPanel';
import {
  PdfWorkerClient,
  createProcessingError,
  createProcessingJob,
  isOutOfMemoryError,
  type ProcessingError,
  type ProcessingErrorMessageKey,
  type ProcessingJob,
  type ProcessingProgress,
} from '../engine';
import {useProcessingJob} from '../hooks/useProcessingJob';
import {COMPRESS_COPY} from './compressCopy';
import {
  type CompressionMode,
  type CompressionPreset,
  getCompressPresetConfig,
} from './compressHelpers';

export interface CompressWorkspaceProps {
  tool: PdfToolDefinition;
  validationRule: FileValidationRule;
}

interface InspectedFileState {
  managed: ManagedFileItem;
  inspectState: 'pending' | 'inspecting' | 'ready' | 'error';
  pageCount?: number;
  inspectWarnings?: string[];
  errorMessageKey?: ProcessingErrorMessageKey;
}

function isProcessingError(value: unknown): value is ProcessingError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    'messageKey' in value &&
    'recoverable' in value
  );
}

export function CompressWorkspace({
  tool,
  validationRule,
}: CompressWorkspaceProps) {
  const {t} = useTranslation();
  const presetSelectId = useId();

  const [fileItem, setFileItem] = useState<InspectedFileState | null>(null);
  const [mode, setMode] = useState<CompressionMode>('structure');
  const [preset, setPreset] = useState<CompressionPreset>('balanced');
  const [stripMetadata, setStripMetadata] = useState(true);

  const [rasterPhase, setRasterPhase] = useState<{
    active: boolean;
    progress: ProcessingProgress;
    startedAt: number;
    error: ProcessingError | null;
  } | null>(null);
  const [rasterElapsedMs, setRasterElapsedMs] = useState(0);

  const {job, elapsedMs, isRunning, startJob, cancelJob, discardResults} =
    useProcessingJob();

  const inspectClientRef = useRef<PdfWorkerClient | null>(null);
  const inspectAbortRef = useRef<AbortController | null>(null);
  const cachedBufferRef = useRef<ArrayBuffer | null>(null);
  const rasterAbortRef = useRef<AbortController | null>(null);

  const dropzoneSelectButtonRef = useRef<HTMLButtonElement>(null);
  const runButtonRef = useRef<HTMLButtonElement>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const errorPanelRef = useRef<HTMLDivElement>(null);
  const inspectErrorRef = useRef<HTMLParagraphElement>(null);

  const userInitiatedJobRef = useRef(false);
  const prevCombinedStatusRef = useRef<string>('idle');

  const combinedIsRunning = isRunning || Boolean(rasterPhase?.active);

  useEffect(() => {
    return () => {
      inspectAbortRef.current?.abort();
      inspectAbortRef.current = null;
      rasterAbortRef.current?.abort();
      rasterAbortRef.current = null;
      inspectClientRef.current?.dispose();
      inspectClientRef.current = null;
      cachedBufferRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!rasterPhase?.active) {
      return undefined;
    }
    const anchor = rasterPhase.startedAt;
    setRasterElapsedMs(Math.max(0, Date.now() - anchor));
    const timer = window.setInterval(() => {
      setRasterElapsedMs(Math.max(0, Date.now() - anchor));
    }, 250);
    return () => {
      window.clearInterval(timer);
    };
  }, [rasterPhase?.active, rasterPhase?.startedAt]);

  const effectiveStatus = rasterPhase?.active
    ? 'processing'
    : rasterPhase?.error
      ? rasterPhase.error.code === 'CANCELLED'
        ? 'cancelled'
        : 'failed'
      : job.status;

  useEffect(() => {
    const prevStatus = prevCombinedStatusRef.current;
    prevCombinedStatusRef.current = effectiveStatus;

    if (!userInitiatedJobRef.current) {
      return;
    }

    if (prevStatus !== 'succeeded' && effectiveStatus === 'succeeded') {
      resultHeadingRef.current?.focus();
    } else if (
      prevStatus !== effectiveStatus &&
      (effectiveStatus === 'failed' || effectiveStatus === 'cancelled')
    ) {
      errorPanelRef.current?.focus();
    }
  }, [effectiveStatus]);

  useEffect(() => {
    if (fileItem?.inspectState === 'error') {
      inspectErrorRef.current?.focus();
    }
  }, [fileItem?.inspectState]);

  const inspectFile = useCallback(async (managed: ManagedFileItem) => {
    inspectAbortRef.current?.abort();
    const abortController = new AbortController();
    inspectAbortRef.current = abortController;

    cachedBufferRef.current = null;
    setRasterPhase(null);
    setFileItem({
      managed,
      inspectState: 'inspecting',
    });

    try {
      const signature = await sniffFileSignature(managed.file);
      if (abortController.signal.aborted) {
        return;
      }

      if (signature !== 'pdf') {
        setFileItem({
          managed,
          inspectState: 'error',
          errorMessageKey: 'notAPdf',
        });
        return;
      }

      if (managed.file.size > PROCESSING_LIMITS.maxFileSizeBytes) {
        setFileItem({
          managed,
          inspectState: 'error',
          errorMessageKey: 'fileTooLarge',
        });
        return;
      }

      const rawBuffer = await managed.file.arrayBuffer();
      if (abortController.signal.aborted) {
        return;
      }

      if (!inspectClientRef.current) {
        inspectClientRef.current = new PdfWorkerClient();
      }

      const result = await inspectClientRef.current.runJob({
        jobId: `inspect-${managed.id}`,
        toolId: 'internal:pdf-inspect',
        files: [
          {
            name: managed.metadata.sanitizedName,
            mimeType: managed.metadata.mimeType,
            size: managed.file.size,
            bytes: rawBuffer.slice(0),
          },
        ],
        options: {mode: 'inspect'},
        timeoutMs: PROCESSING_LIMITS.jobTimeoutMs,
        signal: abortController.signal,
      });

      if (abortController.signal.aborted) {
        return;
      }

      if (result.stats.isEncrypted) {
        setFileItem({
          managed,
          inspectState: 'error',
          errorMessageKey: 'passwordProtectedPdf',
        });
        return;
      }

      const pageCount = result.stats.pageCount ?? 0;
      if (pageCount <= 0) {
        setFileItem({
          managed,
          inspectState: 'error',
          errorMessageKey: 'corruptPdf',
        });
        return;
      }

      cachedBufferRef.current = rawBuffer;
      setFileItem({
        managed,
        inspectState: 'ready',
        pageCount,
        inspectWarnings: result.warnings,
      });
    } catch (err) {
      if (abortController.signal.aborted) {
        return;
      }
      const messageKey: ProcessingErrorMessageKey = isProcessingError(err)
        ? err.messageKey
        : 'corruptPdf';
      setFileItem({
        managed,
        inspectState: 'error',
        errorMessageKey: messageKey,
      });
    } finally {
      if (inspectAbortRef.current === abortController) {
        inspectAbortRef.current = null;
      }
    }
  }, []);

  const handleDropzoneFilesChange = (nextManaged: ManagedFileItem[]) => {
    userInitiatedJobRef.current = false;
    rasterAbortRef.current?.abort();
    setRasterPhase(null);
    discardResults();
    if (nextManaged.length === 0) {
      inspectAbortRef.current?.abort();
      cachedBufferRef.current = null;
      setFileItem(null);
      return;
    }

    const picked = nextManaged[0];
    if (fileItem?.managed.id === picked.id) {
      return;
    }
    void inspectFile(picked);
  };

  const handleStartOver = () => {
    userInitiatedJobRef.current = false;
    inspectAbortRef.current?.abort();
    rasterAbortRef.current?.abort();
    setRasterPhase(null);
    discardResults();
    cachedBufferRef.current = null;
    setFileItem(null);
    requestAnimationFrame(() => {
      dropzoneSelectButtonRef.current?.focus();
    });
  };

  const presetConfig = useMemo(() => getCompressPresetConfig(preset), [preset]);
  const exceedsMode3PageCap = Boolean(
    mode === 'pages-as-images' &&
      fileItem?.pageCount &&
      fileItem.pageCount > PROCESSING_LIMITS.compressMode3MaxPages
  );

  const canRun = Boolean(
    !combinedIsRunning &&
      fileItem?.inspectState === 'ready' &&
      (fileItem.pageCount ?? 0) >= 1 &&
      !exceedsMode3PageCap
  );

  const executeCompression = async (
    targetMode: CompressionMode,
    allowLargerOutput = false
  ) => {
    if (!fileItem || fileItem.inspectState !== 'ready') {
      return;
    }
    if (
      targetMode === 'pages-as-images' &&
      (fileItem.pageCount ?? 0) > PROCESSING_LIMITS.compressMode3MaxPages
    ) {
      return;
    }

    userInitiatedJobRef.current = true;
    rasterAbortRef.current?.abort();
    setRasterPhase(null);

    const commonLimits = {
      maxFileSizeBytes: PROCESSING_LIMITS.maxFileSizeBytes,
      maxTotalSizeBytes: PROCESSING_LIMITS.maxTotalSizeBytes,
      maxFilesCount: 1,
      jobTimeoutMs: PROCESSING_LIMITS.jobTimeoutMs,
    };

    if (targetMode !== 'pages-as-images') {
      void startJob({
        toolId: tool.id,
        files: [fileItem.managed.file],
        options: {
          mode: targetMode,
          stripMetadata,
          imageQuality: presetConfig.imageQuality,
          maxImageDimension: presetConfig.maxImageDimension,
          allowLargerOutput,
        },
        limits: commonLimits,
        requirePdfMagicBytes: true,
        preloadedBuffers: cachedBufferRef.current
          ? [cachedBufferRef.current]
          : undefined,
      });
      return;
    }

    // Mode 3: dynamically load pdf.js rasterizer ONLY when Mode 3 executes
    const controller = new AbortController();
    rasterAbortRef.current = controller;
    const startedAt = Date.now();
    setRasterPhase({
      active: true,
      startedAt,
      progress: {
        mode: 'determinate',
        percent: 2,
        stageLabel: 'Preparing page renderer',
      },
      error: null,
    });

    try {
      const sourceBuffer =
        cachedBufferRef.current ?? (await fileItem.managed.file.arrayBuffer());
      if (!cachedBufferRef.current) {
        cachedBufferRef.current = sourceBuffer;
      }

      const {rasterizePdfPages} = await import('./usePdfRasterize');
      const rasterizedPages = await rasterizePdfPages({
        sourceBuffer,
        pageDpi: presetConfig.pageDpi,
        imageQuality: presetConfig.imageQuality,
        maxPixelsPerPage: PROCESSING_LIMITS.compressMode3MaxPixelsPerPage,
        maxPages: PROCESSING_LIMITS.compressMode3MaxPages,
        signal: controller.signal,
        onProgress: (progress) => {
          setRasterPhase((prev) =>
            prev ? {...prev, progress} : prev
          );
        },
      });

      if (controller.signal.aborted) {
        return;
      }

      setRasterPhase(null);
      await startJob({
        toolId: tool.id,
        files: [fileItem.managed.file],
        options: {
          mode: 'pages-as-images',
          stripMetadata,
          allowLargerOutput,
          rasterizedPages,
        },
        limits: commonLimits,
        requirePdfMagicBytes: true,
        preloadedBuffers: [sourceBuffer],
      });
    } catch (err) {
      const mappedErr = isProcessingError(err)
        ? err
        : controller.signal.aborted
          ? createProcessingError('CANCELLED', 'Mode 3 rasterization cancelled.')
          : isOutOfMemoryError(err)
            ? createProcessingError(
                'OUT_OF_MEMORY',
                err instanceof Error ? err.message : 'Out of memory during rasterization'
              )
            : createProcessingError(
                'CORRUPT_PDF',
                err instanceof Error ? err.message : String(err)
              );

      setRasterPhase({
        active: false,
        startedAt,
        progress: {mode: 'determinate', percent: 0},
        error: mappedErr,
      });
    } finally {
      if (rasterAbortRef.current === controller) {
        rasterAbortRef.current = null;
      }
    }
  };

  const handleRun = () => {
    if (!canRun) {
      return;
    }
    void executeCompression(mode, false);
  };

  const handleRetry = () => {
    userInitiatedJobRef.current = false;
    setRasterPhase(null);
    discardResults();
    requestAnimationFrame(() => {
      if (runButtonRef.current && !runButtonRef.current.disabled) {
        runButtonRef.current.focus();
      } else {
        dropzoneSelectButtonRef.current?.focus();
      }
    });
  };

  const handleCancelActive = () => {
    if (rasterPhase?.active) {
      rasterAbortRef.current?.abort();
    } else {
      cancelJob();
    }
  };

  const handleSwitchToMode = (nextMode: CompressionMode) => {
    setMode(nextMode);
    userInitiatedJobRef.current = false;
    setRasterPhase(null);
    discardResults();
    requestAnimationFrame(() => {
      runButtonRef.current?.focus();
    });
  };

  const managedFiles = useMemo(
    () => (fileItem ? [fileItem.managed] : []),
    [fileItem]
  );

  const pageBadgeText =
    fileItem?.inspectState === 'ready' && typeof fileItem.pageCount === 'number'
      ? `${fileItem.pageCount} ${
          fileItem.pageCount === 1
            ? t.workspace.pagesUnitSingular
            : t.workspace.pagesUnitPlural
        }`
      : null;

  const processingPanelJob: ProcessingJob = rasterPhase?.active
    ? {
        ...createProcessingJob({
          id: 'rasterize-phase',
          toolId: tool.id,
          inputFiles: [],
          options: {},
        }),
        status: 'processing',
        progress: rasterPhase.progress,
        startedAt: rasterPhase.startedAt,
      }
    : job;

  const activeError =
    rasterPhase?.error ??
    (job.status === 'failed' || job.status === 'cancelled'
      ? (job.error ??
        createProcessingError(
          job.status === 'cancelled' ? 'CANCELLED' : 'UNKNOWN',
          'Compression stopped without an error payload.'
        ))
      : null);

  const strongerModeCandidate: CompressionMode | null =
    job.result?.stats.compressionMode === 'structure'
      ? 'images'
      : job.result?.stats.compressionMode === 'images'
        ? 'pages-as-images'
        : null;

  const strongerModeLabel =
    strongerModeCandidate === 'images'
      ? COMPRESS_COPY.tryStrongerImagesButton
      : strongerModeCandidate === 'pages-as-images'
        ? COMPRESS_COPY.tryStrongerRasterizeButton
        : undefined;

  const presetLabelText =
    preset === 'light'
      ? COMPRESS_COPY.presetLightLabel
      : preset === 'balanced'
        ? COMPRESS_COPY.presetBalancedLabel
        : COMPRESS_COPY.presetStrongLabel;

  const modeSummaryLabel =
    mode === 'structure'
      ? COMPRESS_COPY.modeStructureLabel
      : mode === 'images'
        ? COMPRESS_COPY.modeImagesLabel
        : COMPRESS_COPY.modeRasterizeLabel;

  return (
    <div className="space-y-6">
      <FileDropzone
        toolName={tool.name}
        validationRule={validationRule}
        controlledFiles={managedFiles}
        onFilesChange={handleDropzoneFilesChange}
        disabled={combinedIsRunning}
        hideQueue
        isLiveTool
        selectButtonRef={dropzoneSelectButtonRef}
      />

      <p className="text-xs text-slate-500">
        {t.toolLanding.livePrivacyNotice} {t.workspace.memoryNotice}
      </p>

      {fileItem && (
        <Card padding="none" className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600">
                <FileText className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-slate-900">
                  {fileItem.managed.metadata.sanitizedName}
                </p>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums text-slate-500">
                  <span>{fileItem.managed.metadata.formattedSize}</span>
                  {(fileItem.inspectState === 'pending' ||
                    fileItem.inspectState === 'inspecting') && (
                    <span className="inline-flex items-center gap-1.5 text-blue-700">
                      <Spinner size="sm" label={t.workspace.inspectingLabel} />
                      <span>{t.workspace.inspectingLabel}</span>
                    </span>
                  )}
                  {pageBadgeText && (
                    <Badge variant="success" size="sm">
                      {pageBadgeText}
                    </Badge>
                  )}
                </div>
              </div>
            </div>

            <Button
              variant="ghost"
              size="sm"
              disabled={combinedIsRunning}
              onClick={handleStartOver}
            >
              {t.fileManager.clearAllButton}
            </Button>
          </div>

          {fileItem.inspectState === 'error' && (
            <div className="border-t border-slate-200 px-4 py-3 sm:px-5">
              <p
                ref={inspectErrorRef}
                tabIndex={-1}
                className="flex items-center gap-1.5 rounded-sm text-xs font-medium text-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-700"
              >
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {fileItem.errorMessageKey
                    ? t.processingErrors[fileItem.errorMessageKey]
                    : t.workspace.inspectErrorFallback}
                </span>
              </p>
            </div>
          )}

          {fileItem.inspectWarnings && fileItem.inspectWarnings.length > 0 && (
            <div className="border-t border-slate-200 px-4 py-3 sm:px-5">
              <Alert variant="warning">
                <ul className="list-disc space-y-1 ps-4">
                  {fileItem.inspectWarnings.map((warning, idx) => (
                    <li key={idx}>{warning}</li>
                  ))}
                </ul>
              </Alert>
            </div>
          )}
        </Card>
      )}

      {fileItem?.inspectState === 'ready' && (
        <Card padding="md" className="space-y-5">
          <h2 className="text-base font-semibold text-slate-900">
            {COMPRESS_COPY.heading}
          </h2>

          <RadioGroup label={COMPRESS_COPY.modeLabel}>
            <Radio
              name="compress-mode"
              value="structure"
              checked={mode === 'structure'}
              onChange={() => setMode('structure')}
              disabled={combinedIsRunning}
              label={COMPRESS_COPY.modeStructureLabel}
              description={COMPRESS_COPY.modeStructureDesc}
            />
            <Radio
              name="compress-mode"
              value="images"
              checked={mode === 'images'}
              onChange={() => setMode('images')}
              disabled={combinedIsRunning}
              label={COMPRESS_COPY.modeImagesLabel}
              description={COMPRESS_COPY.modeImagesDesc}
            />
            <Radio
              name="compress-mode"
              value="pages-as-images"
              checked={mode === 'pages-as-images'}
              onChange={() => setMode('pages-as-images')}
              disabled={combinedIsRunning}
              label={COMPRESS_COPY.modeRasterizeLabel}
              description={COMPRESS_COPY.modeRasterizeDesc}
            />
          </RadioGroup>

          {mode === 'pages-as-images' && (
            <Alert
              variant="warning"
              title={COMPRESS_COPY.mode3PreRunWarningTitle}
            >
              {COMPRESS_COPY.mode3PreRunWarningBody}
            </Alert>
          )}

          {exceedsMode3PageCap && (
            <Alert variant="danger">
              {COMPRESS_COPY.mode3PageCapErrorPrefix}{' '}
              {PROCESSING_LIMITS.compressMode3MaxPages}{' '}
              {COMPRESS_COPY.mode3PageCapErrorSuffix}
            </Alert>
          )}

          {(mode === 'images' || mode === 'pages-as-images') && (
            <div className="max-w-md">
              <Label htmlFor={presetSelectId}>{COMPRESS_COPY.presetLabel}</Label>
              <Select
                id={presetSelectId}
                value={preset}
                onChange={(e) => setPreset(e.target.value as CompressionPreset)}
                disabled={combinedIsRunning}
                className="mt-1.5"
                options={[
                  {value: 'light', label: COMPRESS_COPY.presetLightLabel},
                  {value: 'balanced', label: COMPRESS_COPY.presetBalancedLabel},
                  {value: 'strong', label: COMPRESS_COPY.presetStrongLabel},
                ]}
              />
            </div>
          )}

          <div>
            <Checkbox
              checked={stripMetadata}
              onChange={(e) => setStripMetadata(e.target.checked)}
              disabled={combinedIsRunning}
              label={COMPRESS_COPY.stripMetadataLabel}
              description={COMPRESS_COPY.stripMetadataDesc}
            />
          </div>

          <p aria-live="polite" className="text-sm font-medium text-slate-700">
            {COMPRESS_COPY.summaryPrefix} {modeSummaryLabel}
            {mode !== 'structure' ? ` · ${presetLabelText}` : ''}
          </p>

          <Button
            ref={runButtonRef}
            variant="primary"
            size="lg"
            disabled={!canRun}
            leftIcon={<Play className="h-4 w-4" aria-hidden="true" />}
            onClick={handleRun}
          >
            {COMPRESS_COPY.runButton}
          </Button>
        </Card>
      )}

      <ProcessingPanel
        job={processingPanelJob}
        elapsedMs={rasterPhase?.active ? rasterElapsedMs : elapsedMs}
        onCancel={handleCancelActive}
      />

      {!rasterPhase && job.status === 'succeeded' && job.result && (
        <ResultPanel
          result={job.result}
          headingRef={resultHeadingRef}
          onDiscard={handleStartOver}
          discardLabel={t.processing.startOverButton}
          onTryStrongerMode={
            job.result.notSmaller && strongerModeCandidate
              ? () => handleSwitchToMode(strongerModeCandidate)
              : undefined
          }
          tryStrongerModeLabel={strongerModeLabel}
          onDownloadLargerAnyway={
            job.result.notSmaller
              ? () => {
                  const usedMode =
                    job.result?.stats.compressionMode ?? mode;
                  void executeCompression(usedMode, true);
                }
              : undefined
          }
        />
      )}

      {activeError && (
        <div className="space-y-3">
          <ErrorPanel
            error={activeError}
            panelRef={errorPanelRef}
            onRetry={handleRetry}
          />
          {activeError.code === 'FEATURE_UNSUPPORTED' && (
            <Alert variant="info">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span>{COMPRESS_COPY.featureUnsupportedHelp}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => handleSwitchToMode('structure')}
                >
                  {COMPRESS_COPY.switchToStructureButton}
                </Button>
              </div>
            </Alert>
          )}
        </div>
      )}
    </div>
  );
}
