# Copyright (c) 2026 LogBrew
"""OpenAI Agents SDK tracing processor that sends traces and errors to LogBrew."""

from openai_agents_logbrew._processor import (
    OPENAI_AGENTS_LOGBREW_SDK_VERSION,
    LogBrewTracingProcessor,
    instrument_openai_agents,
)

__all__ = ["OPENAI_AGENTS_LOGBREW_SDK_VERSION", "LogBrewTracingProcessor", "instrument_openai_agents"]
