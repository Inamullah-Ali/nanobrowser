import type { Session } from '@src/browser-control';
import { describe, expect, it, vi } from 'vitest';
import {
  applyHumanInput,
  containsPaymentField,
  detectInvalidCredentialsError,
  detectManualIntervention,
  extractLoginFields,
  extractOneTimeCodeFields,
  extractVerificationChoices,
  hasUnsentCodeButton,
  isVerificationCompleted,
  isSignedInPage,
  normalizeInputFields,
  parseHumanInputValues,
  secretInputType,
  verificationState,
} from '../human-input';

describe('Jarvis human input', () => {
  it('only exposes field metadata in the user-input report', () => {
    expect(
      normalizeInputFields([
        {
          target: { ref: 'e12', ignored: 'not forwarded' },
          label: 'Password',
          type: 'password',
          value: 'not part of the report',
        },
      ]),
    ).toEqual([
      {
        key: 'jarvis-field-1',
        label: 'Password',
        type: 'password',
        target: { ref: 'e12' },
        required: true,
      },
    ]);
  });

  it('rejects repeated refs so each card input has one verified target', () => {
    expect(() =>
      normalizeInputFields([
        { target: { ref: 'e12' }, label: 'Email', type: 'email' },
        { target: { ref: 'e12' }, label: 'Password', type: 'password' },
      ]),
    ).toThrow('A requested input field target was repeated.');
  });

  it('requires a target ref and bounds each submitted value', () => {
    expect(() => parseHumanInputValues([{ target: { role: 'textbox' }, value: 'x' }])).toThrow(
      'A submitted form value is invalid.',
    );
    expect(() => parseHumanInputValues([{ target: { ref: 'e12' }, value: 'x'.repeat(2001) }])).toThrow(
      'A submitted form value is invalid.',
    );
  });

  it('keeps payment-card fields out of Jarvis input cards', () => {
    expect(containsPaymentField([{ label: 'Card number' }])).toBe(true);
    expect(containsPaymentField([{ label: 'One-time verification code' }])).toBe(false);
  });

  it('recognizes verification code fields and keeps them in the secure OTP card', () => {
    expect(
      extractOneTimeCodeFields('snapshot · tab 1\n[e12] textbox "Email verification code"\n[e13] button "Verify"'),
    ).toMatchObject([{ type: 'otp', label: 'Email verification code', target: { ref: 'e12' } }]);
    expect(secretInputType('One-time code')).toBe('otp');
    expect(secretInputType('Password')).toBe('password');
  });

  it('extracts login credentials as secure fields from a page snapshot', () => {
    expect(
      extractLoginFields(
        'snapshot · tab 1\n[e12] textbox "Phone Number or Email"\n[e13] textbox "Password" = "••••••"',
      ),
    ).toEqual([
      {
        key: 'jarvis-field-1',
        label: 'Phone Number or Email',
        type: 'email',
        target: { ref: 'e12' },
        required: true,
      },
      {
        key: 'jarvis-field-2',
        label: 'Password',
        type: 'password',
        target: { ref: 'e13' },
        required: true,
      },
    ]);
  });

  it('detects invalid credentials without treating a plain login form as a failure', () => {
    expect(detectInvalidCredentialsError('Incorrect username or password entered. Please try again.')).toBe(
      'The website says the email/username or password is incorrect. Please enter them again.',
    );
    expect(detectInvalidCredentialsError('The password you entered is incorrect.')).toBe(
      'The website says the email/username or password is incorrect. Please enter them again.',
    );
    expect(detectInvalidCredentialsError('[e12] textbox "Username"\n[e13] textbox "Password"')).toBeNull();
  });

  it('waits for a visible send-code action before prompting for the code', () => {
    expect(hasUnsentCodeButton('snapshot · tab 1\n[e12] textbox "Verification code"\n[e13] button "Send code"')).toBe(
      true,
    );
    expect(hasUnsentCodeButton('snapshot · tab 1\n[e12] textbox "Verification code"\n[e13] button "Resend code"')).toBe(
      false,
    );
  });

  it('extracts account verification method choices from the page snapshot', () => {
    expect(
      extractVerificationChoices(
        'snapshot · tab 1\nSecurity Verification\n[e12] button "Verify through Email"\n[e13] button "Confirm through WHATSAPP"',
      ),
    ).toEqual(['Verify through Email', 'Confirm through WHATSAPP']);
    expect(extractVerificationChoices('snapshot · tab 1\n[e12] button "Verify through Email"')).toEqual([]);
  });

  it('detects CAPTCHA and blocked-page text for a manual browser handoff', () => {
    expect(detectManualIntervention('Please complete the CAPTCHA to continue.')).toBe('CAPTCHA detected');
    expect(detectManualIntervention('Please check the "I am not a robot" box.')).toBe('CAPTCHA detected');
    expect(detectManualIntervention('Access denied: request was blocked.')).toBe('The website blocked the request.');
    expect(detectManualIntervention('Welcome back to your account.')).toBeNull();
  });

  it('recognizes completed verification before a stale OTP field can prompt again', () => {
    expect(isVerificationCompleted('https://daraz.pk/biztoken=...SECOND_VERIFY_PASS')).toBe(true);
    expect(isVerificationCompleted('Verification completed successfully.')).toBe(true);
    expect(isVerificationCompleted('Please enter the verification code.')).toBe(false);
    expect(isSignedInPage("ANAMULLAH ALI'S ACCOUNT\nMy Orders\nLog Out\nVerification code")).toBe(false);
    expect(isSignedInPage("ANAMULLAH ALI'S ACCOUNT\nMy Orders\nLog Out")).toBe(true);
  });

  it('distinguishes verification success, failure, and loading', () => {
    expect(verificationState('Welcome back', 'https://www.daraz.pk/account')).toBe('success');
    expect(verificationState('The verification code is incorrect', 'https://member.daraz.pk/user/verification')).toBe(
      'failure',
    );
    expect(verificationState('Please enter the verification code', 'https://member.daraz.pk/user/verification')).toBe(
      'pending',
    );
  });

  it('uses the controller set action with explicit user authorization and stops on failure', async () => {
    const failure = { ok: false, text: 'Field is no longer available.' };
    const call = vi.fn<Session['call']>().mockResolvedValue(failure);
    const values = [
      { target: { ref: 'e12' }, value: 'private value' },
      { target: { ref: 'e13' }, value: 'second value' },
    ];
    const signal = new AbortController().signal;

    await expect(applyHumanInput({ call }, values, signal)).resolves.toEqual(failure);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(
      'set',
      { target: { ref: 'e12' }, value: 'private value', observe: 'none' },
      { humanInput: true, signal },
    );
  });
});
