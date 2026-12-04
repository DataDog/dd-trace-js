import tracer from 'dd-trace';

const llmobs = tracer.init({
  llmobs: {
    mlApp: 'test',
    agentlessEnabled: false
  }
}).llmobs;

tracer.use('elevenlabs', { estimatedCostEnabled: true });

class Test {
  @llmobs.decorate({ kind: 'agent' })
  runChain (input: string) {
    llmobs.annotate({
      inputData: 'this is a',
      outputData: 'test',
      tags: { team: 'ml' },
      costTags: ['team']
    })

    return 'world'
  }
}

const test: Test = new Test();
test.runChain('hello');
