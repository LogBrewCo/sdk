<?php

declare(strict_types=1);

namespace LogBrew;

/**
 * Whether a worker lifecycle can start an operation. A shut down lifecycle holds its shutdown
 * response instead, so it can never be busy and shut down at once.
 *
 * @internal LogBrewWorkerLifecycle owns it.
 */
enum WorkerLifecycleState
{
    case Ready;
    case Busy;
}
