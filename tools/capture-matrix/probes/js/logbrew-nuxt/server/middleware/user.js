export default defineEventHandler((event) => {
  const account = /(?:^|;\s*)account=([^;]+)/u.exec(getHeader(event, "cookie") ?? "")?.[1];
  if (account) {
    event.context.logbrew?.setUser(account);
  }
});
