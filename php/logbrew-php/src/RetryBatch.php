<?php

declare(strict_types=1);

namespace LogBrew;

/**
 * A sent batch that is not yet acknowledged. After a failed send it goes first, byte for byte.
 *
 * @internal LogBrewClient owns it.
 */
final readonly class RetryBatch
{
    public function __construct(
        public string $body,
        public int $events,
        public bool $carriesReport
    ) {
    }
}
