import React from 'react';
import {Archive, Download, FileText, Trash2} from 'lucide-react';
import {Alert, Button, Card} from '../../../components/ui';
import {triggerOutputDownload} from '../../../services/file/downloadManager';
import {formatBytes} from '../../../services/file/fileValidation';
import {useTranslation} from '../../../services/localization/i18nService';
import {COMPRESS_COPY} from '../compress/compressCopy';
import {formatSizeDeltaSummary} from '../compress/compressHelpers';
import type {OutputFile, ProcessingResult} from '../engine';

export interface ResultPanelProps {
  result: ProcessingResult;
  onDiscard: () => void;
  onDownload?: (output: OutputFile) => void;
  discardLabel?: string;
  headingRef?: React.Ref<HTMLHeadingElement>;
  onTryStrongerMode?: () => void;
  tryStrongerModeLabel?: string;
  onDownloadLargerAnyway?: () => void;
  className?: string;
}

export function ResultPanel({
  result,
  onDiscard,
  onDownload,
  discardLabel,
  headingRef,
  onTryStrongerMode,
  tryStrongerModeLabel,
  onDownloadLargerAnyway,
  className,
}: ResultPanelProps) {
  const {t} = useTranslation();

  const handleDownload = (output: OutputFile) => {
    if (onDownload) {
      onDownload(output);
    } else {
      triggerOutputDownload(output);
    }
  };

  const showMetadata = !result.stats.isEncrypted;
  const archive = result.archive;
  const isCompressionResult = Boolean(result.stats.compressionMode);
  const isNotSmallerBlocked = Boolean(
    result.notSmaller && result.outputs.length === 0
  );
  const sizeDelta = isCompressionResult
    ? formatSizeDeltaSummary(
        result.stats.inputTotalBytes,
        result.stats.outputTotalBytes
      )
    : null;

  return (
    <Card padding="md" className={className}>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
          <div>
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="rounded-sm text-base font-semibold text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-700"
            >
              {isCompressionResult
                ? COMPRESS_COPY.resultHeading
                : t.processing.statsHeading}
            </h2>
            <p className="mt-0.5 font-mono text-xs tabular-nums text-slate-500">
              {result.stats.durationMs} ms ·{' '}
              {formatBytes(result.stats.inputTotalBytes)}
              {sizeDelta ? ` → ${sizeDelta.afterFormatted}` : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {archive && (
              <Button
                variant="primary"
                size="sm"
                leftIcon={<Archive className="h-4 w-4" aria-hidden="true" />}
                onClick={() => handleDownload(archive)}
              >
                {t.processing.downloadAllZipButton}
              </Button>
            )}

            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Trash2 className="h-4 w-4" aria-hidden="true" />}
              onClick={onDiscard}
            >
              {discardLabel ?? t.processing.discardResultsButton}
            </Button>
          </div>
        </div>

        {isNotSmallerBlocked && sizeDelta && (
          <Alert variant="warning" title={COMPRESS_COPY.notSmallerHeading}>
            <div className="space-y-3">
              <p>
                {COMPRESS_COPY.notSmallerBody}{' '}
                <span className="font-mono font-medium tabular-nums">
                  {sizeDelta.beforeFormatted} → {sizeDelta.afterFormatted}
                </span>
                .
              </p>
              {(onTryStrongerMode || onDownloadLargerAnyway) && (
                <div className="flex flex-wrap items-center gap-2.5">
                  {onTryStrongerMode && tryStrongerModeLabel && (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={onTryStrongerMode}
                    >
                      {tryStrongerModeLabel}
                    </Button>
                  )}
                  {onDownloadLargerAnyway && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={onDownloadLargerAnyway}
                    >
                      {COMPRESS_COPY.downloadAnywayButton}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </Alert>
        )}

        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {typeof result.stats.pageCount === 'number' && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <dt className="text-xs text-slate-500">
                {t.processing.pagesLabel}
              </dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                {result.stats.pageCount}
              </dd>
            </div>
          )}

          {sizeDelta && (
            <>
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <dt className="text-xs text-slate-500">
                  {COMPRESS_COPY.originalSizeLabel}
                </dt>
                <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                  {sizeDelta.beforeFormatted}
                </dd>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <dt className="text-xs text-slate-500">
                  {COMPRESS_COPY.outputSizeLabel}
                </dt>
                <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                  {sizeDelta.afterFormatted}
                </dd>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <dt className="text-xs text-slate-500">
                  {COMPRESS_COPY.savedLabel}
                </dt>
                <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                  {sizeDelta.notSmaller
                    ? `+${formatBytes(sizeDelta.afterBytes - sizeDelta.beforeBytes)}`
                    : `-${formatBytes(sizeDelta.deltaBytes)} (${sizeDelta.percentSaved}%)`}
                </dd>
              </div>
            </>
          )}

          {typeof result.stats.recompressedImagesCount === 'number' && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <dt className="text-xs text-slate-500">
                {COMPRESS_COPY.recompressedImagesLabel}
              </dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                {result.stats.recompressedImagesCount}
              </dd>
            </div>
          )}

          {typeof result.stats.skippedImagesCount === 'number' &&
            result.stats.skippedImagesCount > 0 && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <dt className="text-xs text-slate-500">
                  {COMPRESS_COPY.skippedImagesLabel}
                </dt>
                <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                  {result.stats.skippedImagesCount}
                </dd>
              </div>
            )}

          {!isCompressionResult && result.outputs.length > 0 && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <dt className="text-xs text-slate-500">
                {t.processing.outputCountLabel}
              </dt>
              <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-900">
                {result.outputs.length}
              </dd>
            </div>
          )}

          {typeof result.stats.isEncrypted === 'boolean' &&
            !isCompressionResult && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <dt className="text-xs text-slate-500">
                  {t.processing.protectedLabel}
                </dt>
                <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                  {result.stats.isEncrypted
                    ? t.processing.protectedYes
                    : t.processing.protectedNo}
                </dd>
              </div>
            )}

          {showMetadata && result.stats.metadata?.title && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <dt className="text-xs text-slate-500">
                {t.processing.metadataTitleLabel}
              </dt>
              <dd className="mt-0.5 truncate text-sm font-medium text-slate-900">
                {result.stats.metadata.title}
              </dd>
            </div>
          )}

          {showMetadata && result.stats.metadata?.producer && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <dt className="text-xs text-slate-500">
                {t.processing.metadataProducerLabel}
              </dt>
              <dd className="mt-0.5 truncate text-sm font-medium text-slate-900">
                {result.stats.metadata.producer}
              </dd>
            </div>
          )}
        </dl>

        {result.stats.rasterizedTextRemoved && (
          <Alert
            variant="warning"
            title={COMPRESS_COPY.mode3ResultWarningTitle}
          >
            <p>{COMPRESS_COPY.mode3ResultWarningBody}</p>
          </Alert>
        )}

        {result.stats.interactiveFeaturesDetected && (
          <Alert variant="warning" title={t.processing.warningsHeading}>
            <p>{t.processing.interactiveFeaturesNote}</p>
          </Alert>
        )}

        {(() => {
          const displayWarnings = result.stats.rasterizedTextRemoved
            ? result.warnings.filter((w) => !w.includes('flat JPEG images'))
            : result.warnings;
          return (
            displayWarnings.length > 0 && (
              <Alert variant="warning" title={t.processing.warningsHeading}>
                <ul className="list-disc space-y-1 ps-4">
                  {displayWarnings.map((warning, idx) => (
                    <li key={idx}>{warning}</li>
                  ))}
                </ul>
              </Alert>
            )
          );
        })()}

        {!isNotSmallerBlocked && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
            {t.processing.visualVerificationAdvice}
          </p>
        )}

        {!isNotSmallerBlocked && (
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              {t.processing.outputsHeading}
            </h3>

            {result.outputs.length > 0 ? (
              <ul className="mt-3 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
                {result.outputs.map((output, index) => (
                  <li
                    key={`${output.name}-${index}`}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-700">
                        <FileText className="h-4 w-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-slate-900">
                          {output.name}
                        </p>
                        <p className="font-mono text-xs tabular-nums text-slate-500">
                          {formatBytes(output.size)} · {output.mimeType}
                        </p>
                      </div>
                    </div>

                    <Button
                      variant={archive ? 'secondary' : 'primary'}
                      size="sm"
                      leftIcon={<Download className="h-4 w-4" aria-hidden="true" />}
                      onClick={() => handleDownload(output)}
                    >
                      {t.processing.downloadButton}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm text-slate-600">
                {t.processing.noOutputsNotice}
              </p>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
