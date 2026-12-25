// Local release checks. Each subprocess is restricted to its own scratch folder.
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {execFileSync} from 'node:child_process'

if(process.platform!=='win32')throw Error('Windows x64 required')
const parent=realpathSync(tmpdir())
for(const test of ['tests/Desktop.ps1','windows/Test-Transfer.ps1']) {
  const folder=mkdtempSync(join(parent,'relay-test-'))
  try {
    execFileSync('powershell.exe',['-NoProfile','-STA','-ExecutionPolicy','RemoteSigned',
      '-File',resolve(test),'-TestDirectory',folder],{stdio:'inherit',windowsHide:true})
  } finally {
    const target=realpathSync(folder)
    if(dirname(target)===parent && /^relay-test-[a-zA-Z0-9]{6}$/.test(basename(target)))
      rmSync(target,{recursive:true,maxRetries:4,retryDelay:250})
  }
}
