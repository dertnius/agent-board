// Resolver hook: point the SDK import at a local fake so extension.mjs can be
// loaded and exercised without a Copilot process.
export async function resolve(specifier, context, next) {
  if (specifier === "@github/copilot-sdk/extension") {
    return { url: new URL("./sdk-fake.mjs", import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
