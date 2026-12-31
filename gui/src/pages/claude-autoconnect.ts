export function reconcileAutoConnectState(response: {
  autoConnectSupported?: unknown;
  systemEnv?: unknown;
}): { autoConnectSupported: boolean; systemEnv: boolean } {
  const autoConnectSupported = response.autoConnectSupported === true;
  return {
    autoConnectSupported,
    systemEnv: autoConnectSupported && response.systemEnv === true,
  };
}
