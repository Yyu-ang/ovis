### Fixed
- AI reports from a connected PC now reach the notification center on your other PCs even when that PC has an
  access token set. The cross-PC report pull was refused with 401 on such PCs and retried silently, so reports
  stayed local while the sender was told they were delivered. A peer that still cannot be synced is now named,
  with the error, in the inbox summary instead of failing silently, and a PC whose report store was reset is
  re-pulled from the start instead of having its reports skipped.
