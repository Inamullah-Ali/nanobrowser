export function Welcome() {
  return (
    <div className="nb-wave min-h-full">
      <main className="mx-auto max-w-2xl p-8">
        <h1 className="font-serif text-[28px] font-normal leading-tight">Jarvis Web Agent</h1>
        <p className="mt-4 text-[15px] leading-relaxed">
          This extension connects to Jarvis Desktop. Gemini access is provided securely by Jarvis; no API key is
          configured in the extension.
        </p>
      </main>
    </div>
  )
}
