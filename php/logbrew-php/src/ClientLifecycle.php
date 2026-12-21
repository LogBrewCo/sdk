<?php

declare(strict_types=1);

namespace LogBrew;

/**
 * The single lifecycle state of a client, so it can never be closed while it still flushes.
 *
 * @internal LogBrewClient owns it.
 */
enum ClientLifecycle
{
    case Open;
    case Flushing;
    case ShuttingDown;
    case Closed;
}
