import type { Result, Session, Target } from '@src/browser-control';

export type HumanInputField = {
  key: string;
  label: string;
  type: 'text' | 'email' | 'tel' | 'password' | 'otp';
  target: { ref: string };
  required: boolean;
};

export type HumanInputValue = {
  target: { ref: string };
  value: string;
};

export function containsPaymentField(fields: ReadonlyArray<Pick<HumanInputField, 'label'>>): boolean {
  return fields.some(field => /\b(card|payment|billing)\b|cvv|cvc/i.test(field.label));
}

export function isOneTimeCodeLabel(label: string): boolean {
  return /\b(?:otp|one[-\s]?time(?:\s+password)?|verification\s+code|security\s+code|authentication\s+code|passcode)\b/i.test(
    label,
  );
}

export function extractOneTimeCodeFields(snapshot: string): HumanInputField[] {
  const verificationContext =
    /\b(?:verification|one[-\s]?time|otp|authentication|security code|email code|sms code)\b/i.test(snapshot);
  const candidates = snapshot.split('\n').flatMap(line => {
    const match = line.match(/^\s*\[([^\]]+)\]\s+(?:textbox|searchbox|spinbutton)\s+"([^"]*)"/i);
    if (!match) return [];
    const [, ref, label] = match;
    if (!isOneTimeCodeLabel(label) && !(verificationContext && /^code$/i.test(label.trim()))) return [];
    return [{ target: { ref }, label: label || 'Verification code', type: 'otp' }];
  });
  return candidates.length ? normalizeInputFields(candidates.slice(0, 12)) : [];
}

export function extractLoginFields(snapshot: string): HumanInputField[] {
  const candidates = snapshot.split('\n').flatMap(line => {
    const match = line.match(/^\s*\[([^\]]+)\]\s+(?:textbox|searchbox|spinbutton)\s+"([^"]*)"/i);
    if (!match) return [];
    const [, ref, label] = match;
    const normalized = label.trim();
    const isUsername =
      /\b(?:email|e-mail|phone|mobile|username|user name|login(?: id)?|account(?: id)?|member(?: id)?)\b/i.test(
        normalized,
      );
    const isPassword = /\b(?:password|passwd|passcode)\b/i.test(normalized);
    if (!isUsername && !isPassword) return [];
    return [
      {
        target: { ref },
        label: normalized || (isPassword ? 'Password' : 'Email or phone'),
        type: isPassword ? 'password' : /email|e-mail/i.test(normalized) ? 'email' : 'text',
      },
    ];
  });
  const password = candidates.find(field => field.type === 'password');
  if (!password) return [];
  return normalizeInputFields(candidates.slice(0, 12));
}

export function detectInvalidCredentialsError(pageText: string): string | null {
  const invalidCredentials =
    /\b(?:incorrect|invalid|wrong)\s+(?:username|user\s*name|email|e-mail|password|credentials)(?:\s+(?:or|and)\s+(?:username|user\s*name|email|e-mail|password|credentials))?\b/i.test(
      pageText,
    ) ||
    /\b(?:username|user\s*name|email|e-mail|password|credentials)\b.{0,60}\b(?:incorrect|invalid|wrong|does not match|did not match)\b/i.test(
      pageText,
    );
  return invalidCredentials
    ? 'The website says the email/username or password is incorrect. Please enter them again.'
    : null;
}

export function hasUnsentCodeButton(snapshot: string): boolean {
  return /^\s*\[[^\]]+\]\s+(?:button|link)\s+"(?:send(?:\s+(?:(?:the\s+)?verification\s+)?code)?(?:\s+(?:to|via)\s+(?:email|phone|sms))?|get\s+code|email\s+(?:me\s+)?(?:a\s+)?code|text\s+me\s+(?:a\s+)?code)"/im.test(
    snapshot,
  );
}

export function extractVerificationChoices(snapshot: string): string[] {
  if (!/\b(?:security verification|verification method|verify through|confirm through)\b/i.test(snapshot)) {
    return [];
  }
  const choices = snapshot
    .split('\n')
    .flatMap(line => {
      const match = line.match(/^\s*\[([^\]]+)\]\s+(?:button|link)\s+"([^"]+)"/i);
      if (!match) return [];
      const label = match[2].trim();
      if (
        !/\b(?:email|e-mail|sms|phone|whatsapp|whats app)\b/i.test(label) ||
        !/\b(?:verify|confirm|continue|send|use)\b/i.test(label)
      ) {
        return [];
      }
      return [label];
    })
    .filter((label, index, labels) => labels.indexOf(label) === index);
  return choices.length >= 2 ? choices.slice(0, 12) : [];
}

export function detectManualIntervention(pageText: string): string | null {
  if (
    /\b(?:captcha|recaptcha|hcaptcha)\b|cloudflare turnstile|verify (?:that )?you are (?:a )?human|i(?:['’]m| am) not a robot/i.test(
      pageText,
    )
  ) {
    return 'CAPTCHA detected';
  }
  if (
    /\baccess denied\b|\brequest (?:was )?blocked\b|\btemporarily blocked\b|\bunusual traffic\b|\bautomated (?:requests?|traffic) (?:were )?detected\b/i.test(
      pageText,
    )
  ) {
    return 'The website blocked the request.';
  }
  return null;
}

export function isVerificationCompleted(pageText: string): boolean {
  return (
    /\bSECOND_VERIFY_PASS\b/i.test(pageText) ||
    isSignedInPage(pageText) ||
    /\b(?:verification|account|email|phone|identity)[^.\n]{0,100}(?:successful|completed|verified|confirmed)\b/i.test(
      pageText,
    ) ||
    /\b(?:successful|completed|verified|confirmed)[^.\n]{0,100}(?:verification|account|email|phone|identity)\b/i.test(
      pageText,
    ) ||
    /\b(?:welcome back|logged in successfully|you(?:’|')?re signed in)\b/i.test(pageText)
  );
}

export function isSignedInPage(pageText: string): boolean {
  const hasAccountIndicator =
    /\b(?:my account|account overview|account settings|my orders|order history|sign out|log out|logout|profile|[\w'-]+\s+account)\b/i.test(
      pageText,
    );
  const hasVerificationField =
    /\b(?:verification code|one[-\s]?time(?:\s+password)?|otp|security code|authentication code)\b/i.test(
      pageText,
    );
  return hasAccountIndicator && !hasVerificationField;
}

export type VerificationState = 'success' | 'failure' | 'pending';

export function verificationState(pageText: string, url: string): VerificationState {
  if (
    isVerificationCompleted(`${url}\n${pageText}`) ||
    (/\/user\/verification(?:[/?#]|$)/i.test(url) === false && /\b(?:account|dashboard|orders|home)\b/i.test(pageText))
  ) {
    return 'success';
  }
  if (
    /\b(?:invalid|incorrect|wrong|expired|code has expired|verification failed|could not verify|try again)\b/i.test(
      pageText,
    )
  ) {
    return 'failure';
  }
  return 'pending';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeInputFields(value: unknown): HumanInputField[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 12) {
    throw new Error('The requested input fields are invalid.');
  }
  const refs = new Set<string>();
  return value.map((field, index) => {
    if (!isRecord(field) || !isRecord(field.target)) {
      throw new Error('A requested input field is missing its browser target.');
    }
    const ref = field.target.ref;
    if (typeof ref !== 'string' || !ref || ref.length > 64) {
      throw new Error('A requested input field has an invalid browser target.');
    }
    if (refs.has(ref)) {
      throw new Error('A requested input field target was repeated.');
    }
    refs.add(ref);
    if (
      field.type !== 'text' &&
      field.type !== 'email' &&
      field.type !== 'tel' &&
      field.type !== 'password' &&
      field.type !== 'otp'
    ) {
      throw new Error('A requested input field has an unsupported type.');
    }
    const label =
      typeof field.label === 'string' && field.label.trim() ? field.label.trim().slice(0, 120) : `Field ${index + 1}`;
    return {
      key: `jarvis-field-${index + 1}`,
      label,
      type: isOneTimeCodeLabel(label) ? 'otp' : field.type,
      target: { ref },
      required: field.required !== false,
    };
  });
}

export function secretInputType(label: string): 'password' | 'otp' {
  return isOneTimeCodeLabel(label) ? 'otp' : 'password';
}

export function parseHumanInputValues(value: unknown): HumanInputValue[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 12) {
    throw new Error('The submitted form values are invalid.');
  }
  return value.map(field => {
    if (
      !isRecord(field) ||
      !isRecord(field.target) ||
      typeof field.target.ref !== 'string' ||
      !field.target.ref ||
      field.target.ref.length > 64 ||
      typeof field.value !== 'string' ||
      field.value.length > 2000
    ) {
      throw new Error('A submitted form value is invalid.');
    }
    return {
      target: { ref: field.target.ref },
      value: field.value,
    };
  });
}

export async function applyHumanInput(
  session: Pick<Session, 'call'>,
  values: HumanInputValue[],
  signal?: AbortSignal,
): Promise<Result | null> {
  for (const field of values) {
    const result = await session.call(
      'set',
      { target: field.target satisfies Target, value: field.value, observe: 'none' },
      { humanInput: true, signal },
    );
    if (!result.ok) return result;
  }
  return null;
}
