from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage
from logbrew_dify import read


class InvestigateIssueTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage, None, None]:
        data = read(self.runtime.credentials, "issues_investigate", tool_parameters)
        yield self.create_json_message(data)
