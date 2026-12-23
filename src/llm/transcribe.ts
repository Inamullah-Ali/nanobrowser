// Gemini transcription for short recordings. The audio arrives as bytes and the resulting text goes into the composer.
import { createGoogle } from '@ai-sdk/google';
import { NoTranscriptGeneratedError, transcribe } from 'ai';
import type { ProviderKind } from './providers';

export interface VoiceModel {
  id: string;
  label: string;
}

/** The voice models offered for each provider kind; a provider of another kind has none. */
export const VOICE_MODELS: Partial<Record<ProviderKind, VoiceModel[]>> = {
  gemini: [{ id: 'gemini-3.5-transcribe', label: 'Gemini 3.5 Transcribe' }],
};

export function voiceModelsFor(kind: ProviderKind): VoiceModel[] {
  return VOICE_MODELS[kind] ?? [];
}

export interface TranscriptionSpec {
  kind: ProviderKind;
  modelName: string;
  apiKey: string;
  baseUrl?: string;
}

export interface TranscribeOptions {
  /** The language spoken, as a BCP 47 tag (`zh-TW`); none to let the model detect it. */
  language?: string;
  abortSignal?: AbortSignal;
  /** Custom fetch, used by tests to inspect requests. */
  fetch?: typeof fetch;
}

/**
 * The codes Gemini Transcribe lists for the languages of the settings menu. A language it does not list (Traditional
 * Mandarin, Spain's Spanish) is sent with no code, so Gemini detects it.
 */
const GEMINI_CODES: Record<string, string> = {
  'en-US': 'en-US',
  'en-GB': 'en-GB',
  'zh-CN': 'cmn-Hans-CN',
  'ja-JP': 'ja-JP',
  'ko-KR': 'ko-KR',
  'fr-FR': 'fr-FR',
  'de-DE': 'de-DE',
  'it-IT': 'it-IT',
  'pt-BR': 'pt-BR',
};

/**
 * The provider options for a recording.
 */
export function languageOptions(kind: ProviderKind, language?: string): Record<string, Record<string, unknown>> {
  if (kind !== 'gemini') return {};
  const code = language ? GEMINI_CODES[language] : undefined;
  return code ? { google: { languageCodes: [code] } } : {};
}

/** Turns a recording into text with the chosen voice model: '' when nothing was heard. Throws the provider's error. */
export async function transcribeAudio(
  spec: TranscriptionSpec,
  audio: Uint8Array,
  options: TranscribeOptions = {},
): Promise<string> {
  const { kind, modelName, apiKey } = spec;
  if (kind !== 'gemini') throw new Error('Jarvis Web Agent supports Google Gemini only.')
  const baseURL = spec.baseUrl?.trim() ? { baseURL: spec.baseUrl.trim() } : {};
  const model = createGoogle({ apiKey, ...baseURL, fetch: options.fetch }).transcription(modelName)
  try {
    const result = await transcribe({
      model,
      audio,
      providerOptions: languageOptions(kind, options.language) as never,
      maxRetries: 1,
      abortSignal: options.abortSignal,
    });
    return result.text.trim();
  } catch (error) {
    // The SDK throws when the model heard nothing; that is an empty transcript, not a failure.
    if (NoTranscriptGeneratedError.isInstance(error)) return '';
    throw error;
  }
}
