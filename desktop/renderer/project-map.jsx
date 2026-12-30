import React from 'react';
import { FolderOpen, Unplug } from 'lucide-react';

export function ProjectMap({ api, workspace, needDesk, status }) {
  const start = !workspace || needDesk;
  return <div className="project project--quiet" data-start={start}>
    <div className="quiet-mark" role="img" aria-label="Biscuit" />
    {start && <div className="start-actions">
      <button className="primary" onClick={api.pickDesk}><FolderOpen size={15}/>选择文件夹</button>
      {!status.ready && <button onClick={api.openConnections}><Unplug size={15}/>模型与订阅</button>}
    </div>}
  </div>;
}
