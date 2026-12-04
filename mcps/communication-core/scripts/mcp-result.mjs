export function isMcpToolFailure(result) {
  const data = result?.structuredContent;
  return Boolean(result?.isError || data?.ok === false || data?.error);
}
