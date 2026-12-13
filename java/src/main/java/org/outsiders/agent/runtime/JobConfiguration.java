package org.outsiders.agent.runtime;

import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

@Configuration(proxyBeanMethods = false)
// Bean Validation reads the nested configuration fields in native executables.
@RegisterReflectionForBinding(AgentSettings.class)
class JobConfiguration {
    @Bean(defaultCandidate = false)
    ThreadPoolTaskExecutor agentWorker() {
        var executor = new ThreadPoolTaskExecutor();
        executor.setThreadNamePrefix("outsiders-job-");
        executor.setMaxPoolSize(1);
        executor.setAwaitTerminationSeconds(35);
        return executor;
    }
}
