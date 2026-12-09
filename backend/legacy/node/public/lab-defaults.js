/** The internal BPMN canvas has no candidate elements and never prefills XML. */
export const EMPTY_BPMN_CANVAS = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" id="Definitions_1" targetNamespace="https://interview-labs.example/process">
  <bpmn:process id="Process_1" isExecutable="false" />
  <bpmndi:BPMNDiagram id="Diagram_1"><bpmndi:BPMNPlane id="Plane_1" bpmnElement="Process_1" /></bpmndi:BPMNDiagram>
</bpmn:definitions>`;

export function isUntouchedLabStarter(artifact, legacyStarter, editorVersion = 0) {
  return editorVersion < 2 && !!legacyStarter && !!artifact && !artifact.startedAt && !artifact.finishedAt
    && !artifact.notes && artifact.source === legacyStarter
    && Object.values(artifact.data || {}).every(value => value === '' || value == null);
}
