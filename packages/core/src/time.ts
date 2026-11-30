const london = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const stamp = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}

export function validateSoldAt(value: string, reportDate: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match || !validDate(reportDate) || !validDate(match[1])) return false;
  if (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return false;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return false;
  const parts = Object.fromEntries(london.formatToParts(new Date(instant)).map(part => [part.type, part.value]));
  const date = `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
  // Matching local clock and calendar date also verifies the supplied UTC offset.
  return date === reportDate && date === match[1] && parts.hour === match[2] && parts.minute === match[3] && parts.second === match[4];
}
