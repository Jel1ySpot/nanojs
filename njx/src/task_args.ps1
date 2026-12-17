$njxArgs = ConvertFrom-Json -InputObject $env:NJX_TASK_ARGS
$njxStatement = [scriptblock]::Create($env:NJX_TASK).Ast.EndBlock.Statements[-1]
if ($njxStatement -is [System.Management.Automation.Language.PipelineAst]) {
    $njxCommand = $njxStatement.PipelineElements[-1]
    if ($njxCommand -is [System.Management.Automation.Language.CommandAst]) {
        $njxName = $njxCommand.GetCommandName()
        if ($njxName -and $ExecutionContext.InvokeCommand.GetCommand($njxName, 'All').CommandType -eq 'Application') {
            # Legacy native binding drops empty strings and reinterprets quotes.
            # Quote each Windows argv element, then pass the entire line verbatim.
            $env:NJX_TASK_ARGS = ($njxArgs | ForEach-Object {
                '"' + ($_ -replace '(\\+)(?="|\z)', '$1$1').Replace('"', '\"') + '"'
            }) -join ' '
            $njxArgs = @('--%', '%NJX_TASK_ARGS%')
        }
    }
}
