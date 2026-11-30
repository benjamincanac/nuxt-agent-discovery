// Which Nitro serves the build, so a suite can tell it runs where it means to.
export default defineEventHandler(() => ({ major: '__nitro__' in globalThis ? 3 : 2 }))
